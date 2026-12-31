import type { ProjectFramework, ProjectLanguage, ProjectLayout, ProjectPlan, ProjectWarning } from '@codeproject/types';
import type { Action, ElementTarget, Execution, ExecutionOptions, TestCase } from '@model/actions';
import type { TestListItem } from '@model/testList';
import type { FeatureId, WorkspaceFeaturesView } from '@features/catalog';
import type { A11yViolation } from '@a11y/types';
import type { ErrorKind, ExceptionPolicy, ExceptionRule, RecoveryStep } from '@exceptions/types';
import type { KnownLogError, LogDecisionAction, LogLevel, PublicLogSource } from '@logs/types';

export interface BrowserInfo { name: 'chromium' | 'firefox' | 'webkit'; label: string; installed: boolean }
export interface ChannelInfo { channel: NonNullable<ExecutionOptions['channel']>; label: string; installed: boolean }
export interface EditOp { op: string; index: number; to: number; json: string; explanation: string; error?: string }
export interface EditProposal {
  id: string; testId: string; instruction: string; model: string; summary: string; notes: string[];
  operations: EditOp[]; codeBefore: string; codeAfter: string; diff: string;
  after: Pick<TestCase, 'name' | 'actions' | 'variables'>;
}

const token = new URLSearchParams(location.search).get('token') ?? localStorage.getItem('studioToken') ?? undefined;
if (token) localStorage.setItem('studioToken', token);

const call = async <T,>(method: string, url: string, body?: unknown): Promise<T> => (await request<T>(method, url, body)).json;

async function request<T>(method: string, url: string, body?: unknown): Promise<{ json: T; next?: string }> {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  // A signed-out (or removed) user: let the app show the sign-in screen again.
  if (res.status === 401 && !url.startsWith('/api/auth/')) window.dispatchEvent(new Event('hw-signed-out'));
  if (!res.ok) throw new Error(json.error ?? res.statusText);
  return { json: json as T, next: res.headers.get('x-next-cursor') ?? undefined };
}

export type Role = 'owner' | 'editor' | 'viewer';
export interface PublicUser { id: string; name: string; email?: string; admin: boolean; disabled: boolean }
export interface Workspace { id: string; name: string; createdAt: number; createdBy: string; role: Role }
export interface SsoProvider { id: string; label: string; kind: string }
export interface Me { mode: 'none' | 'local' | 'sso' | 'proxy'; user: PublicUser | null; needsSetup: boolean; passwords?: boolean; sso?: SsoProvider[]; workspaces: Workspace[] }
export interface Member { workspaceId: string; userId: string; role: Role; addedAt: number; user: PublicUser }
export interface CodegenResult { code: string; language: string; editorLanguage?: string; fileName?: string; warnings?: string[] }
export interface ExportFormat { id: string; label: string; framework: string; language: string; editorLanguage: string; version: string }
export interface CodeProjectChoice { testIds: string[]; language: ProjectLanguage; framework: ProjectFramework; layout: ProjectLayout; name?: string; package?: string }
export interface CodeProjectView { folder: string; files: Array<{ path: string; content?: string; size?: number }>; warnings: ProjectWarning[]; stats: ProjectPlan['stats']; run: string[] }
export interface Comment { id: string; workspaceId: string; testId: string; stepId?: string; authorId: string; body: string; createdAt: number; editedAt?: number; resolved?: boolean; resolvedBy?: string; author: PublicUser }
export interface ActivityEvent { id: string; workspaceId: string | null; actorId: string; action: string; targetType?: string; targetId?: string; testId?: string; at: number; details?: Record<string, string | number | boolean | null>; actor: { id: string; name: string } }
export interface ApiToken { id: string; name?: string; createdAt: number; lastUsedAt?: number }
export interface Invite { inviteCode: string; invitePath: string; expiresAt: number }

export const teamApi = {
  me: () => call<Me>('GET', '/api/auth/me'),
  login: (email: string, password: string) => call<{ user: PublicUser }>('POST', '/api/auth/login', { email, password }),
  setup: (name: string, email: string, password: string) => call<{ user: PublicUser }>('POST', '/api/auth/setup', { name, email, password }),
  acceptInvite: (code: string, password: string, name?: string) => call<{ user: PublicUser }>('POST', '/api/auth/accept-invite', { code, password, name }),
  logout: () => call('POST', '/api/auth/logout'),
  tokens: () => call<ApiToken[]>('GET', '/api/auth/tokens'),
  createToken: (name: string) => call<ApiToken & { token: string }>('POST', '/api/auth/tokens', { name }),
  revokeToken: (id: string) => call('DELETE', `/api/auth/tokens/${id}`),
  users: () => call<Array<PublicUser & { hasPassword: boolean }>>('GET', '/api/users'),
  addUser: (name: string, email: string, admin: boolean) => call<{ user: PublicUser } & Partial<Invite>>('POST', '/api/users', { name, email, admin }),
  reinvite: (id: string) => call<Invite>('POST', `/api/users/${id}/invite`),
  updateUser: (id: string, patch: { admin?: boolean; disabled?: boolean; name?: string }) => call<PublicUser>('PATCH', `/api/users/${id}`, patch),
  workspaces: () => call<Workspace[]>('GET', '/api/workspaces'),
  createWorkspace: (name: string) => call<Workspace>('POST', '/api/workspaces', { name }),
  renameWorkspace: (id: string, name: string) => call<Workspace>('PATCH', `/api/workspaces/${id}`, { name }),
  deleteWorkspace: (id: string) => call('DELETE', `/api/workspaces/${id}`),
  members: (ws: string) => call<Member[]>('GET', `/api/workspaces/${ws}/members`),
  addMember: (ws: string, email: string, role: Role) => call<Member>('POST', `/api/workspaces/${ws}/members`, { email, role }),
  setRole: (ws: string, userId: string, role: Role) => call('PATCH', `/api/workspaces/${ws}/members/${userId}`, { role }),
  removeMember: (ws: string, userId: string) => call('DELETE', `/api/workspaces/${ws}/members/${userId}`),
  comments: (testId: string) => call<Comment[]>('GET', `/api/tests/${testId}/comments`),
  addComment: (testId: string, body: string, stepId?: string) => call<Comment>('POST', `/api/tests/${testId}/comments`, { body, stepId }),
  updateComment: (id: string, patch: { body?: string; resolved?: boolean }) => call<Comment>('PATCH', `/api/comments/${id}`, patch),
  deleteComment: (id: string) => call('DELETE', `/api/comments/${id}`),
  activity: (ws: string, testId?: string) => call<ActivityEvent[]>('GET', testId ? `/api/tests/${testId}/activity` : `/api/workspaces/${ws}/activity`),
  share: (testId: string, workspaceId: string, mode: 'copy' | 'move') => call<TestCase>('POST', `/api/tests/${testId}/share`, { workspaceId, mode }),
};

// --- grid ---------------------------------------------------------------------------
export type GridStatusName = 'queued' | 'running' | 'passed' | 'failed' | 'done' | 'error' | 'timeout' | 'stopped';
export interface GridCommand { n: number; at: number; method: string; path: string; name: string; detail?: string; status: number; durationMs: number; error?: string; screenshot?: string }
export interface GridSession {
  id: string; workspaceId: string; userId: string; name?: string; build?: string; project?: string; status: GridStatusName; reason?: string;
  node: string; browserName?: string; browserVersion?: string; platformName?: string; requested: Record<string, unknown>;
  createdAt: number; startedAt?: number; endedAt?: number; lastCommandAt?: number; commands: number; errors: number; screenshots: number;
  video?: string; annotations?: Array<{ at: number; text: string; level?: 'info' | 'warn' | 'error' }>; live?: boolean;
}
export interface GridStatus {
  ready: boolean; running: number; starting: number; queued: number; maxSessions: number; maxSessionsPerUser: number;
  queueTimeoutMs: number; idleTimeoutMs: number; maxDurationMs: number; video: boolean; screenshots: string;
  browsers: Array<{ browserName: string; version?: string; channel?: string; label?: string }>;
  relays: Array<{ name: string; url: string; match?: Record<string, string[]>; maxSessions?: number; running: number }>;
}
export const featuresApi = {
  get: (ws: string) => call<WorkspaceFeaturesView>('GET', `/api/workspaces/${ws}/features`),
  set: (ws: string, features: Partial<Record<FeatureId, boolean>>) => call<WorkspaceFeaturesView>('PUT', `/api/workspaces/${ws}/features`, { features }),
  reset: (ws: string) => call<WorkspaceFeaturesView>('PUT', `/api/workspaces/${ws}/features`, { reset: true }),
};

export const gridApi = {
  status: () => call<GridStatus>('GET', '/api/grid/status'),
  sessions: (q: { workspace?: string; status?: string; build?: string; limit?: number }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    return call<GridSession[]>('GET', `/api/grid/sessions?${p}`);
  },
  session: (id: string) => call<{ session: GridSession; commands: GridCommand[] }>('GET', `/api/grid/sessions/${encodeURIComponent(id)}`),
  stop: (id: string) => call<GridSession>('POST', `/api/grid/sessions/${encodeURIComponent(id)}/stop`),
  remove: (id: string) => call('DELETE', `/api/grid/sessions/${encodeURIComponent(id)}`),
  /** A session file as an object URL (sent with the studio token, which an <img src> cannot carry). */
  async fileUrl(id: string, file: 'video' | `screenshots/${string}`): Promise<string> {
    const res = await fetch(`/api/grid/sessions/${encodeURIComponent(id)}/${file}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error(res.status === 404 ? 'Not found' : res.statusText);
    return URL.createObjectURL(await res.blob());
  },
};

export interface CheckIdea { kind: 'text' | 'visible'; text: string; target: ElementTarget; pageAlias: string }

export type { SiteCheck, SiteFinding, SiteWatch } from '@sitecheck/types';
import type { SiteCheck, SiteWatch } from '@sitecheck/types';
export const siteCheckApi = {
  list: (ws: string) => call<{ checks: SiteCheck[]; watches: SiteWatch[] }>('GET', `/api/workspaces/${encodeURIComponent(ws)}/site-checks`),
  get: (ws: string, id: string) => call<SiteCheck>('GET', `/api/workspaces/${encodeURIComponent(ws)}/site-checks/${id}`),
  start: (ws: string, url: string) => call<SiteCheck>('POST', `/api/workspaces/${encodeURIComponent(ws)}/site-checks`, { url }),
  stop: (ws: string, id: string) => call<SiteCheck>('POST', `/api/workspaces/${encodeURIComponent(ws)}/site-checks/${id}/stop`),
  remove: (ws: string, id: string) => call('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/site-checks/${id}`),
  watch: (ws: string, url: string, notify: string[]) => call<SiteWatch>('POST', `/api/workspaces/${encodeURIComponent(ws)}/site-watches`, { url, notify }),
  unwatch: (ws: string, id: string) => call('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/site-watches/${id}`),
};

export const api = {
  startSession: (url: string, testId?: string, live?: boolean, workspaceId?: string, target?: Pick<TestCase, 'platform' | 'app' | 'device'>) =>
    call<{ id: string; viewport: { width: number; height: number }; live: boolean; platform: string }>('POST', '/api/sessions', { url, testId, live, workspaceId, ...(target ? { platform: target.platform ?? null, app: target.app ?? null, device: target.device ?? null } : {}) }),
  devices: () => call<import('./mobile').DevicesResponse>('GET', '/api/devices'),
  status: () => call<{ liveBrowser: boolean; browsers?: BrowserInfo[]; channels?: ChannelInfo[]; playwright?: string; ai: { enabled: boolean; model: string | null }; grid?: { enabled: boolean; endpoint?: string }; scripts?: { enabled: boolean; executor?: string }; monitors?: { enabled: boolean; local?: boolean }; agentTests?: { enabled: boolean }; welcome?: boolean }>('GET', '/api/status'),
  navigate: (id: string, url: string) => call('POST', `/api/sessions/${id}/navigate`, { url }),
  history: (id: string, kind: 'goBack' | 'goForward' | 'reload') => call('POST', `/api/sessions/${id}/history`, { kind }),
  mode: (id: string, mode: string) => call('POST', `/api/sessions/${id}/mode`, { mode }),
  tab: (id: string, alias: string) => call('POST', `/api/sessions/${id}/tab`, { alias }),
  setSessionActions: (id: string, actions: Action[]) => call('PUT', `/api/sessions/${id}/actions`, { actions }),
  addSessionAction: (id: string, action: Partial<Action>, index?: number) => call<Action>('POST', `/api/sessions/${id}/actions`, { action, index }),
  select: (id: string, target: unknown, values: string[], pageAlias: string) => call('POST', `/api/sessions/${id}/select`, { target, values, pageAlias }),
  fileChooser: (id: string, chooserId: string, files: { name: string; dataBase64: string }[]) => call('POST', `/api/sessions/${id}/filechooser`, { id: chooserId, files }),
  saveSession: (id: string, name?: string, testId?: string, rememberPasswords?: boolean) => call<TestCase>('POST', `/api/sessions/${id}/save`, { name, testId, ...(rememberPasswords !== undefined ? { rememberPasswords } : {}) }),
  checkIdeas: (id: string) => call<{ ideas: CheckIdea[] }>('GET', `/api/sessions/${id}/check-ideas`),
  /** For a page that is closing: the request outlives it. */
  stopSessionOnExit: (id: string) => { void fetch(`/api/sessions/${id}/stop`, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: '{}' }).catch(() => {}); },
  passwords: (testId: string) => call<{ needed: string[]; remembered: { names: string[]; origins: string[]; savedAt: number } | null }>('GET', `/api/tests/${testId}/passwords`),
  forgetPasswords: (testId: string) => call('DELETE', `/api/tests/${testId}/passwords`),
  stopSession: (id: string) => call('POST', `/api/sessions/${id}/stop`),
  /** Every test in the workspace, without steps and data (see test() for one with everything). */
  tests: (workspaceId: string) => call<TestListItem[]>('GET', `/api/tests?view=list&workspaceId=${encodeURIComponent(workspaceId)}`),
  test: (id: string) => call<TestCase>('GET', `/api/tests/${id}`),
  createTest: (t: Partial<TestCase> & { workspaceId?: string }) => call<TestCase>('POST', '/api/tests', t),
  updateTest: (id: string, t: Partial<TestCase>) => call<TestCase>('PUT', `/api/tests/${id}`, t),
  lintFix: (id: string, ids?: string[]) => call<{ applied: string[]; secrets?: string[]; variables?: string[]; test: TestCase }>('POST', `/api/tests/${id}/lint/fix`, { ids }),
  deleteTest: (id: string) => call('DELETE', `/api/tests/${id}`),
  cloneTest: (id: string) => call<TestCase>('POST', `/api/tests/${id}/clone`),
  codegen: (test: Partial<TestCase>, format?: string) => call<CodegenResult>('POST', '/api/codegen', { test, format }),
  /** The files of a code project made from these tests. */
  codeProject: (ws: string, choice: CodeProjectChoice) => call<CodeProjectView>('POST', `/api/workspaces/${encodeURIComponent(ws)}/code-project`, choice),
  downloadCodeProject: async (ws: string, choice: CodeProjectChoice) => {
    const res = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/code-project/zip`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(choice) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url; a.download = res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'project.zip'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  exportFormats: () => call<ExportFormat[]>('GET', '/api/export-formats'),
  approveSnapshot: (executionId: string, stepIndex: number) => call<{ ok: true }>('POST', `/api/executions/${executionId}/steps/${stepIndex}/approve-snapshot`),
  run: (id: string, options: ExecutionOptions, liveSessionId?: string) => call<{ executionId: string }>('POST', `/api/tests/${id}/run`, { options, liveSessionId }),
  execution: (id: string) => call<Execution>('GET', `/api/executions/${id}`),
  stopRun: (id: string) => call('POST', `/api/executions/${id}/stop`),
  quarantine: (id: string, reason?: string) => call<TestCase>('POST', `/api/tests/${id}/quarantine`, { reason }),
  releaseQuarantine: (id: string) => call<TestCase>('DELETE', `/api/tests/${id}/quarantine`),
  executions: (testId: string) => call<Execution[]>('GET', `/api/tests/${testId}/executions`),
  aiStatus: () => call<{ enabled: boolean; model: string | null }>('GET', '/api/ai/status'),
  decideHeal: (execId: string, healId: string, accept: boolean) => call<{ test: TestCase; execution: Execution }>('POST', `/api/executions/${execId}/heals/${healId}/${accept ? 'accept' : 'reject'}`),
  explainA11y: (execId: string, ruleId: string) => call<A11yViolation>('POST', `/api/executions/${execId}/a11y/${encodeURIComponent(ruleId)}/explain`),
  acceptAllHeals: (execId: string) => call<{ test: TestCase; execution: Execution }>('POST', `/api/executions/${execId}/heals/accept-all`),
  aiEdit: (testId: string, instruction: string, sessionId?: string) => call<EditProposal>('POST', `/api/tests/${testId}/ai/edit`, { instruction, sessionId }),
  acceptEdit: (id: string) => call<TestCase>('POST', `/api/ai/edits/${id}/accept`),
  rejectEdit: (id: string) => call('POST', `/api/ai/edits/${id}/reject`),
};

export function connectWs(onMessage: (m: any) => void): { send: (m: unknown) => void; close: () => void } {
  let ws: WebSocket;
  let closed = false;
  let opened = 0;
  let wait = 500;
  const queue: string[] = [];
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`);
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onopen = () => { opened = Date.now(); while (queue.length) ws.send(queue.shift()!); };
    ws.onclose = () => {
      if (closed) return;
      // Back at once after a blip; when the server keeps refusing, ask less and less often (up to every 30 s).
      wait = opened && Date.now() - opened > 10_000 ? 1000 : Math.min(30_000, wait * 2);
      opened = 0;
      setTimeout(open, wait);
    };
  };
  open();
  return {
    send: (m) => { const s = JSON.stringify(m); if (ws.readyState === WebSocket.OPEN) ws.send(s); else queue.push(s); },
    close: () => { closed = true; ws.close(); },
  };
}

export type { Insights, FlakyTest, StepStat, HealEvent, DayBucket, BrowserStat } from '@insights/analytics';
export type { RunCounts, RunRecord, RunBatch, TestStatus } from '@insights/types';
import type { Insights } from '@insights/analytics';
import type { RunCounts, RunRecord, TestStatus } from '@insights/types';

export const insightsApi = {
  get: (ws: string, q: { days: number; source?: 'studio' | 'ci'; browser?: BrowserInfo['name']; minutesPerHeal?: number }) => {
    const p = new URLSearchParams({ days: String(q.days), tz: String(-new Date().getTimezoneOffset()) });
    if (q.source) p.set('source', q.source);
    if (q.browser) p.set('browser', q.browser);
    if (q.minutesPerHeal !== undefined) p.set('minutesPerHeal', String(q.minutesPerHeal));
    return call<Insights>('GET', `/api/workspaces/${encodeURIComponent(ws)}/insights?${p}`);
  },
  testRuns: (testId: string) => call<RunRecord[]>('GET', `/api/tests/${testId}/runs`),
  /** One page of runs, newest first; `next` is the cursor of the page after it. */
  runs: (ws: string, q: { limit?: number; source?: 'studio' | 'ci'; outcome?: 'passed' | 'failed' | 'flaky'; q?: string; cursor?: string } = {}) => {
    const p = new URLSearchParams({ limit: String(q.limit ?? 100) });
    for (const k of ['source', 'outcome', 'q'] as const) if (q[k]) p.set(k, q[k]);
    return request<RunRecord[]>('GET', `/api/workspaces/${encodeURIComponent(ws)}/runs?${p}${q.cursor ? `&cursor=${q.cursor}` : ''}`);
  },
  runCounts: (ws: string, q: { since?: number; source?: 'studio' | 'ci' } = {}) =>
    call<RunCounts>('GET', `/api/workspaces/${encodeURIComponent(ws)}/runs/counts?${new URLSearchParams({ ...(q.since ? { since: String(q.since) } : {}), ...(q.source ? { source: q.source } : {}) })}`),
  /** The latest results of every test that has run, by test id. */
  testStatus: (ws: string) => call<Record<string, TestStatus>>('GET', `/api/workspaces/${encodeURIComponent(ws)}/test-status`),
  upload: (ws: string, report: unknown) => call<{ runs: number; duplicate: boolean }>('POST', `/api/workspaces/${encodeURIComponent(ws)}/runs`, report),
};

// --- alerts & integrations -------------------------------------------------------------
export type AlertKind = 'test.failed' | 'test.flaky' | 'test.recovered' | 'heal.review' | 'heal.applied' | 'ci.summary' | 'visual.changed' | 'suite.run' | 'monitor.run' | 'report.digest' | 'site.check';
export interface FieldSpec { key: string; label: string; secret?: boolean; required?: boolean; type?: 'text' | 'url' | 'select'; options?: string[]; default?: string; placeholder?: string; help?: string }
export interface ProviderInfo { kind: string; label: string; description: string; fields: FieldSpec[]; supportedEvents: AlertKind[]; defaultEvents: AlertKind[] }
export interface Integration {
  id: string; workspaceId: string; kind: string; name: string; enabled: boolean; events: AlertKind[];
  filters: { sources?: Array<'ci' | 'studio'>; branches?: string[] }; cooldownMinutes: number;
  config: Record<string, string | number | boolean>; secretHints: Record<string, string>;
  createdAt: number; updatedAt: number; lastDelivery?: { at: number; ok: boolean; kind: AlertKind; detail?: string };
}
export interface Delivery { id: string; at: number; kind: AlertKind; ok: boolean; attempts: number; status?: number; detail?: string; tests: number; test?: boolean }
export interface IntegrationInput {
  kind?: string; name?: string; enabled?: boolean; events?: AlertKind[]; filters?: Integration['filters']; cooldownMinutes?: number;
  config?: Record<string, string>; secrets?: Record<string, string | null>;
}

const wsPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}/integrations`;
export const integrationsApi = {
  providers: () => call<{ events: Array<{ kind: AlertKind; label: string }>; providers: ProviderInfo[] }>('GET', '/api/integrations/providers'),
  list: (ws: string) => call<Integration[]>('GET', wsPath(ws)),
  create: (ws: string, body: IntegrationInput) => call<Integration>('POST', wsPath(ws), body),
  update: (ws: string, id: string, body: IntegrationInput) => call<Integration>('PATCH', `${wsPath(ws)}/${id}`, body),
  remove: (ws: string, id: string) => call('DELETE', `${wsPath(ws)}/${id}`),
  test: (ws: string, id: string) => call<Delivery>('POST', `${wsPath(ws)}/${id}/test`),
  deliveries: (ws: string, id: string) => call<Delivery[]>('GET', `${wsPath(ws)}/${id}/deliveries`),
};

// --- environments (dev / staging / production profiles) ------------------------------
export type EnvColor = 'slate' | 'blue' | 'green' | 'amber' | 'red' | 'violet';
export interface Environment {
  id: string; workspaceId: string; name: string; baseUrl?: string; variables: Record<string, string>;
  secretHints: Record<string, string>; color?: EnvColor; isDefault?: boolean; protected?: boolean;
  createdAt: number; createdBy: string; updatedAt: number; updatedBy: string;
}
export interface EnvironmentInput {
  name?: string; baseUrl?: string; variables?: Record<string, string>;
  /** name -> new value; "" removes. Names left out are kept. */
  secrets?: Record<string, string>;
  color?: EnvColor; isDefault?: boolean; protected?: boolean;
}
export interface EnvPreview {
  recordedOn: string | null; runsOn: string | null;
  urls: Array<{ step: number; from: string; to: string }>;
  variables: Array<{ name: string; value: string | null; from: 'environment' | 'test' | 'missing' }>;
  missingSecrets: string[]; protected: boolean;
}
const envPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}/environments`;
export const envApi = {
  list: (ws: string) => call<Environment[]>('GET', envPath(ws)),
  create: (ws: string, body: EnvironmentInput) => call<Environment>('POST', envPath(ws), body),
  update: (ws: string, id: string, body: EnvironmentInput) => call<Environment>('PATCH', `${envPath(ws)}/${id}`, body),
  remove: (ws: string, id: string) => call('DELETE', `${envPath(ws)}/${id}`),
  exportFile: (ws: string) => call<unknown>('GET', `${envPath(ws)}/export`),
  preview: (testId: string, envId: string) => call<EnvPreview>('GET', `/api/tests/${encodeURIComponent(testId)}/environments/${encodeURIComponent(envId)}/preview`),
};

// --- test data tables -----------------------------------------------------------------
export type { DataSet, DataSetSummary } from '@data/types';
import type { DataSet, DataSetSummary } from '@data/types';
export type DataSetView = DataSet & Pick<DataSetSummary, 'columns' | 'usedBy'>;
const dataPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}/data-sets`;
export const dataApi = {
  list: (ws: string) => call<DataSetSummary[]>('GET', dataPath(ws)),
  get: (ws: string, id: string) => call<DataSetView>('GET', `${dataPath(ws)}/${id}`),
  create: (ws: string, body: Pick<DataSet, 'name' | 'rows' | 'source'>) => call<DataSetView>('POST', dataPath(ws), body),
  update: (ws: string, id: string, body: Partial<Pick<DataSet, 'name' | 'rows' | 'source'>> & { renamed?: Record<string, string>; baseUpdatedAt?: number }) => call<DataSetView>('PATCH', `${dataPath(ws)}/${id}`, body),
  remove: (ws: string, id: string) => call('DELETE', `${dataPath(ws)}/${id}`),
  /** The table a test runs through; null = none. */
  use: (testId: string, dataSetId: string | null) => call<TestCase>('PUT', `/api/tests/${testId}/data-set`, { dataSetId }),
};

// --- shared steps (flows) and saved sign-in ------------------------------------------
export interface FlowSummary {
  id: string; name: string; steps: number; params: string[]; variables: Record<string, string>;
  reuseSession: boolean; sessionTtlMinutes?: number; usedBy: Array<{ id: string; name: string }>; updatedAt: number;
}
export const flowsApi = {
  list: (ws: string) => call<{ flows: FlowSummary[]; savedSessions: number }>('GET', `/api/workspaces/${encodeURIComponent(ws)}/flows`),
  update: (testId: string, body: { shared?: boolean; reuseSession?: boolean; sessionTtlMinutes?: number }) => call<TestCase>('PATCH', `/api/tests/${testId}/flow`, body),
  extract: (testId: string, from: number, to: number, name: string, reuseSession?: boolean) => call<{ test: TestCase; flow: TestCase; steps: string[] }>('POST', `/api/tests/${testId}/extract-flow`, { from, to, name, reuseSession }),
  forgetSessions: (ws: string) => call<{ cleared: number }>('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/flows/sessions`),
};

// --- network rules (block / mock / fail / delay / watch) -----------------------------
export type NetworkPresets = Record<string, { label: string; description: string; rules: Array<Omit<import('@model/actions').NetworkRule, 'id'>> }>;
// --- exception handling ---------------------------------------------------------------
export interface ExceptionCatalog {
  kinds: Array<{ kind: ErrorKind; label: string; hint: string }>;
  levels: string[];
  recoveries: RecoveryStep['do'][];
  builtins: Array<ExceptionRule & { defaultOn: boolean; description: string; platforms: string[] }>;
  limits: Record<string, number>;
}
export interface ExplainResult {
  kinds: ErrorKind[]; stepType: string;
  levels: Array<{ level: string; source: string; rules: Array<{ id: string; name: string; action: string; matches: boolean }> }>;
  decision: { level: string; source: string; ruleId: string; ruleName: string; action: 'retry' | 'continue' | 'fail'; delayMs: number; recovery: RecoveryStep[]; passedUp: string[] };
}
const excPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}/exceptions`;
export const exceptionsApi = {
  catalog: () => call<ExceptionCatalog>('GET', '/api/exceptions/catalog'),
  get: (ws: string) => call<ExceptionPolicy>('GET', excPath(ws)),
  save: (ws: string, p: ExceptionPolicy) => call<ExceptionPolicy>('PUT', excPath(ws), p),
  explain: (ws: string, body: { error: string; stepType?: string; target?: string; url?: string; testId?: string; stepIndex?: number; policy?: ExceptionPolicy }) => call<ExplainResult>('POST', `${excPath(ws)}/explain`, body),
};

// --- server logs (Splunk, Loki, Datadog, Elasticsearch, any JSON API) ---------------------
export interface LogField { key: string; label: string; secret?: boolean; required?: boolean; type?: 'text' | 'url' | 'select'; options?: string[]; default?: string; placeholder?: string; help?: string }
export interface LogConnectorInfo { kind: string; label: string; description: string; fields: LogField[]; queryHelp: string; queryPlaceholder: string }
export type LogStatusFilter = 'all' | 'new' | 'review' | 'link' | 'ignore' | 'pass';
const logPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}`;
export const logsApi = {
  connectors: () => call<{ levels: LogLevel[]; connectors: LogConnectorInfo[] }>('GET', '/api/logs/connectors'),
  sources: (ws: string) => call<PublicLogSource[]>('GET', `${logPath(ws)}/log-sources`),
  addSource: (ws: string, body: Record<string, unknown>) => call<PublicLogSource>('POST', `${logPath(ws)}/log-sources`, body),
  updateSource: (ws: string, id: string, body: Record<string, unknown>) => call<PublicLogSource>('PATCH', `${logPath(ws)}/log-sources/${encodeURIComponent(id)}`, body),
  removeSource: (ws: string, id: string) => call<void>('DELETE', `${logPath(ws)}/log-sources/${encodeURIComponent(id)}`),
  testSource: (ws: string, id: string, minutes = 15) => call<{ ok: boolean; entries: number; detail: string; sample: Array<{ ts: number; level: LogLevel; service?: string; message: string }> }>('POST', `${logPath(ws)}/log-sources/${encodeURIComponent(id)}/test`, { minutes }),
  errors: (ws: string, status: LogStatusFilter = 'all', q = '') => call<{ counts: Record<LogStatusFilter, number>; items: KnownLogError[] }>('GET', `${logPath(ws)}/log-errors?status=${status}&q=${encodeURIComponent(q)}`),
  decide: (ws: string, fp: string, body: { action: LogDecisionAction | null; issueKey?: string; issueUrl?: string; note?: string }) => call<KnownLogError>('PUT', `${logPath(ws)}/log-errors/${encodeURIComponent(fp)}/decision`, body),
  confirm: (ws: string, fp: string) => call<KnownLogError>('POST', `${logPath(ws)}/log-errors/${encodeURIComponent(fp)}/confirm`),
  forget: (ws: string, fp: string) => call<void>('DELETE', `${logPath(ws)}/log-errors/${encodeURIComponent(fp)}`),
  jiraSearch: (ws: string, fp: string) => call<{ jql: string; issues: Array<{ key: string; summary: string; status?: string; url: string }> }>('POST', `${logPath(ws)}/log-errors/${encodeURIComponent(fp)}/jira-search`),
  exportUrl: (ws: string) => `${logPath(ws)}/log-errors-export`,
  export: (ws: string) => call<{ known: unknown[] }>('GET', `${logPath(ws)}/log-errors-export`),
};

export const networkApi = {
  presets: () => call<NetworkPresets>('GET', '/api/network/presets'),
};

// --- bug reports from failed runs ---------------------------------------------------
export interface BugCandidate { runId: string; testId: string; testName: string; source: 'studio' | 'ci'; startedAt: number; error?: string; failedStep?: number; stepName?: string; branch?: string; environment?: string }
export interface BugReport {
  title: string; testId: string; testName: string; summary: string;
  environment: Array<{ label: string; value: string }>; steps: string[]; failedStep?: number;
  expected: string; actual: string; error?: string;
  evidence: { screenshot?: string; consoleErrors: string[]; pageErrors: string[]; failedRequests: string[]; serverLogs?: string[] };
  history: string[]; runId: string; source: 'studio' | 'ci'; createdAt: number;
}
export const bugsApi = {
  list: (ws: string) => call<BugCandidate[]>('GET', `/api/workspaces/${encodeURIComponent(ws)}/bugs`),
  report: (runId: string) => call<{ report: BugReport; markdown: string; jira: Array<{ id: string; name: string }> }>('GET', `/api/runs/${encodeURIComponent(runId)}/bug-report`),
  fileJira: (runId: string, integrationId: string, title: string) => call<{ key?: string; url?: string; linkedLogErrors?: number }>('POST', `/api/runs/${encodeURIComponent(runId)}/bug-report/jira`, { integrationId, title }),
};

// --- team defect style --------------------------------------------------------------
export type { DefectDraft, DefectStyle, DraftFields, StyleOverrides, StyleSource, Correction } from '@defects/types';
import type { DefectDraft, DefectStyle, DraftFields, StyleOverrides, StyleSource, Correction } from '@defects/types';
export interface DefectStyleView {
  version: number; updatedAt: number; source: StyleSource; overrides: StyleOverrides; style: DefectStyle; corrections: Correction[];
  counts: { issues: number; examples: number; corrections: number }; exemplars: Array<{ ref: string; summary: string }>; learned: boolean;
  jira?: Array<{ id: string; name: string; projectKey: string }>; ai?: { enabled: boolean; model: string | null }; notes?: string[];
}
export interface FinalDraft { summary: string; description: string; fields: DraftFields; attachScreenshot: boolean }
export const defectsApi = {
  style: (ws: string) => call<DefectStyleView>('GET', `/api/workspaces/${encodeURIComponent(ws)}/defect-style`),
  learn: (ws: string, body: { integrationId?: string; jql?: string; limit?: number; examples?: string; useAi?: boolean }) => call<DefectStyleView>('POST', `/api/workspaces/${encodeURIComponent(ws)}/defect-style/learn`, body),
  saveOverrides: (ws: string, o: StyleOverrides) => call<DefectStyleView>('PUT', `/api/workspaces/${encodeURIComponent(ws)}/defect-style/overrides`, o),
  reset: (ws: string) => call<{ ok: boolean }>('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/defect-style`),
  draft: (runId: string, useAi = true) => call<{ draft: DefectDraft; learned: boolean; jira: Array<{ id: string; name: string }> }>('POST', `/api/runs/${encodeURIComponent(runId)}/defect-draft`, { useAi }),
  file: (draftId: string, integrationId: string, final: FinalDraft) => call<{ key?: string; url?: string; learned: string[]; notes: string[] }>('POST', `/api/defect-drafts/${encodeURIComponent(draftId)}/file`, { integrationId, ...final }),
  feedback: (draftId: string, final: FinalDraft) => call<{ learned: string[] }>('POST', `/api/defect-drafts/${encodeURIComponent(draftId)}/feedback`, final),
};

// --- QA test planner ---------------------------------------------------------------
export type { CaseCoverage, CaseType, DocKind, DomainPack, Limit, PlanCase, PlanRisk, Requirement, SourceDocSummary, TestPlan, TestPlanSummary } from '@planner/types';
import type { CaseCoverage, CaseType, DocKind, DomainPack, Limit, PlanCase, Requirement, SourceDoc, SourceDocSummary, TestPlan, TestPlanSummary } from '@planner/types';

export interface PlannerOverview { docs: SourceDocSummary[]; domains: DomainPack[]; plans: TestPlanSummary[]; ai: { enabled: boolean; model: string | null }; confluence: boolean }
export type PlanWithCoverage = TestPlan & { coverage: CaseCoverage[] };
export interface NewPlan { name?: string; focus?: string; release?: string; appUrl?: string; docIds: string[]; domainIds: string[]; types: CaseType[]; maxCases?: number; useAi: boolean }

/** The AI writing one planned test (src/server/writer.ts). */
export interface WriterJob {
  id: string; planId: string; caseId: string; startedAt: number; endedAt?: number;
  progress: { phase: 'writing' | 'replaying'; step: number; of: number; last?: string };
  status: 'running' | 'ready' | 'unstable' | 'partial' | 'mismatch' | 'failed' | 'stopped';
  summary?: string; notes?: string[]; testId?: string;
}

const pl = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}/planner`;
export const plannerApi = {
  overview: (ws: string) => call<PlannerOverview>('GET', pl(ws)),
  addText: (ws: string, title: string, kind: DocKind, text: string, fileName?: string) => call<SourceDocSummary>('POST', `${pl(ws)}/docs`, { title, kind, text, fileName }),
  addPdf: (ws: string, fileName: string, kind: DocKind, pdfBase64: string, title?: string) => call<SourceDocSummary>('POST', `${pl(ws)}/docs`, { fileName, kind, pdfBase64, title }),
  addConfluence: (ws: string, body: { url: string; email?: string; token?: string; kind: DocKind; title?: string }) => call<SourceDocSummary>('POST', `${pl(ws)}/docs/confluence`, body),
  doc: (ws: string, id: string) => call<SourceDoc & { requirements: Requirement[]; limits: Limit[] }>('GET', `${pl(ws)}/docs/${id}`),
  updateDoc: (ws: string, id: string, patch: { title?: string; kind?: DocKind }) => call<SourceDocSummary>('PATCH', `${pl(ws)}/docs/${id}`, patch),
  deleteDoc: (ws: string, id: string) => call('DELETE', `${pl(ws)}/docs/${id}`),
  suggest: (ws: string, docIds: string[]) => call<Array<{ id: string; name: string; score: number }>>('POST', `${pl(ws)}/suggest-domains`, { docIds }),
  savePack: (ws: string, pack: Partial<DomainPack>, id?: string) => call<DomainPack>(id ? 'PUT' : 'POST', id ? `${pl(ws)}/domains/${id}` : `${pl(ws)}/domains`, pack),
  deletePack: (ws: string, id: string) => call('DELETE', `${pl(ws)}/domains/${id}`),
  generate: (ws: string, body: NewPlan) => call<PlanWithCoverage>('POST', `${pl(ws)}/plans`, body),
  plan: (ws: string, id: string) => call<PlanWithCoverage>('GET', `${pl(ws)}/plans/${id}`),
  renamePlan: (ws: string, id: string, name: string) => call<TestPlanSummary>('PATCH', `${pl(ws)}/plans/${id}`, { name }),
  deletePlan: (ws: string, id: string) => call('DELETE', `${pl(ws)}/plans/${id}`),
  updateCase: (ws: string, planId: string, caseId: string, patch: Partial<PlanCase>) => call<PlanCase>('PATCH', `${pl(ws)}/plans/${planId}/cases/${caseId}`, patch),
  caseToTest: (ws: string, planId: string, caseId: string) => call<{ test: TestCase; case: PlanCase }>('POST', `${pl(ws)}/plans/${planId}/cases/${caseId}/test`),
  makeTests: (ws: string, planId: string, caseIds?: string[]) => call<{ created: number; tests: Array<{ caseId: string; testId: string; name: string }> }>('POST', `${pl(ws)}/plans/${planId}/tests`, caseIds ? { caseIds } : {}),
  writing: (ws: string) => call<{ available: boolean; jobs: WriterJob[] }>('GET', `${pl(ws)}/writing`),
  writeCase: (ws: string, planId: string, caseId: string) => call<WriterJob>('POST', `${pl(ws)}/plans/${planId}/cases/${caseId}/write`),
  stopWriting: (ws: string, jobId: string) => call('DELETE', `${pl(ws)}/writing/${jobId}`),
  /** Downloads an export (fetch + blob, so the API token header is sent). */
  download: async (ws: string, planId: string, format: 'md' | 'csv' | 'spec' | 'json') => {
    const res = await fetch(`${pl(ws)}/plans/${planId}/export?format=${format}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
    const name = res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? `test-plan.${format}`;
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a'); a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};

// --- script suites (existing tests in any language) ----------------------------------------
import type { PublicSuite, RuntimePreset, ScriptRun, SuiteNotify, SuiteSchedule } from '@scripts/types';
export type { PublicSuite, RuntimePreset, ScriptRun, SuiteNotify, SuiteSchedule };
export type ScriptRunSummary = Omit<ScriptRun, 'log' | 'tests'> & { failures: string[] };
export interface SuiteInput {
  name?: string; description?: string; framework?: string; runtime?: string; image?: string;
  source?: { kind: 'git'; url: string; ref?: string; dir?: string } | { kind: 'none' } | { kind: 'upload' };
  setup?: string; command?: string; results?: string[]; env?: Record<string, string>; secretEnv?: Record<string, string | null>;
  useGrid?: boolean; timeoutMinutes?: number; enabled?: boolean; localRuns?: boolean;
  schedules?: Array<Partial<SuiteSchedule> & { cron: string }>; notify?: SuiteNotify[];
}
export type { Inspection } from '@scripts/inspect';
import type { Inspection } from '@scripts/inspect';
const sPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}`;
export const scriptsApi = {
  info: () => call<{ runtimes: RuntimePreset[]; executor: { id: string; description: string }; grid: boolean; maxTimeoutMinutes: number; maxUploadBytes: number; running: number; queued: number }>('GET', '/api/scripts/runtimes'),
  cron: (cron: string, timezone: string) => call<{ description: string; next: number[] }>('POST', '/api/scripts/cron', { cron, timezone }),
  list: (ws: string) => call<PublicSuite[]>('GET', `${sPath(ws)}/suites`),
  get: (ws: string, id: string) => call<PublicSuite & { files: string[] }>('GET', `${sPath(ws)}/suites/${id}`),
  create: (ws: string, body: SuiteInput) => call<PublicSuite>('POST', `${sPath(ws)}/suites`, body),
  update: (ws: string, id: string, body: SuiteInput) => call<PublicSuite>('PATCH', `${sPath(ws)}/suites/${id}`, body),
  remove: (ws: string, id: string) => call('DELETE', `${sPath(ws)}/suites/${id}`),
  /** Reads a repository and proposes how to run it. Saves nothing. */
  inspect: (ws: string, url: string, gitToken?: string) => call<Inspection | { needsToken: true; tokenRefused: boolean }>('POST', `${sPath(ws)}/suite-inspect`, { url, ...(gitToken ? { token: gitToken } : {}) }),
  inspectFile: async (ws: string, file: File) => {
    const res = await fetch(`${sPath(ws)}/suite-inspect/files?name=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: file,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error ?? res.statusText);
    return json as Inspection;
  },
  upload: async (ws: string, id: string, file: File) => {
    const res = await fetch(`${sPath(ws)}/suites/${id}/files?name=${encodeURIComponent(file.name)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: file,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error ?? res.statusText);
    return json as PublicSuite & { files: string[] };
  },
  run: (ws: string, id: string) => call<ScriptRun>('POST', `${sPath(ws)}/suites/${id}/runs`, {}),
  runs: (ws: string, suiteId?: string, limit = 50) => call<ScriptRunSummary[]>('GET', `${sPath(ws)}/script-runs?limit=${limit}${suiteId ? `&suiteId=${encodeURIComponent(suiteId)}` : ''}`),
  getRun: (ws: string, id: string) => call<ScriptRun>('GET', `${sPath(ws)}/script-runs/${id}`),
  cancel: (ws: string, id: string) => call('POST', `${sPath(ws)}/script-runs/${id}/cancel`, {}),
  log: async (ws: string, id: string) => {
    const res = await fetch(`${sPath(ws)}/script-runs/${id}/log`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error(res.statusText);
    return res.text();
  },
};

// --- synthetic monitors -------------------------------------------------------------------------
export type { Monitor, MonitorRun, MonitorLocationRun, MonitorIteration, MonitorStats, MonitorTarget, MonitorLoad, MonitorThresholds, MonitorNotifyWhen, Percentiles } from '@monitor/types';
import type { Monitor as MonitorT, MonitorRun as MonitorRunT, MonitorLocationRun as MonitorLocationRunT } from '@monitor/types';
export interface MonitorLocationInfo {
  id: string; name: string; region?: string; kind: 'local' | 'agent'; online: boolean; enabled: boolean; tokenHint?: string; createdAt?: number;
  maxConcurrency: number; queued?: number; running?: number;
  agent?: { version?: string; hostname?: string; platform?: string; browser?: boolean; lastSeenAt: number; maxConcurrency?: number };
}
export type MonitorRunSummary = Omit<MonitorRunT, 'locations'> & { locations: Array<Omit<MonitorLocationRunT, 'iterations'> & { done: number }> };
export type MonitorInput = Partial<Pick<MonitorT, 'name' | 'description' | 'target' | 'load' | 'thresholds' | 'locations' | 'environmentId' | 'notify' | 'enabled'>> & { schedules?: Array<{ id?: string; cron: string; timezone: string; enabled?: boolean }> };
const mPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}`;
export const monitorsApi = {
  info: () => call<{ local: boolean; limits: { iterations: number; concurrency: number; intervalMs: number; timeoutMs: number; locations: number }; running: number; waiting: number }>('GET', '/api/monitors/info'),
  list: (ws: string) => call<MonitorT[]>('GET', `${mPath(ws)}/monitors`),
  create: (ws: string, body: MonitorInput) => call<MonitorT>('POST', `${mPath(ws)}/monitors`, body),
  update: (ws: string, id: string, body: MonitorInput) => call<MonitorT>('PATCH', `${mPath(ws)}/monitors/${id}`, body),
  remove: (ws: string, id: string) => call('DELETE', `${mPath(ws)}/monitors/${id}`),
  run: (ws: string, id: string) => call<MonitorRunT>('POST', `${mPath(ws)}/monitors/${id}/runs`, {}),
  runs: (ws: string, monitorId?: string, limit = 50) => call<MonitorRunSummary[]>('GET', `${mPath(ws)}/monitor-runs?limit=${limit}${monitorId ? `&monitorId=${encodeURIComponent(monitorId)}` : ''}`),
  getRun: (ws: string, id: string) => call<MonitorRunT>('GET', `${mPath(ws)}/monitor-runs/${id}`),
  cancel: (ws: string, id: string) => call('POST', `${mPath(ws)}/monitor-runs/${id}/cancel`, {}),
  locations: (ws: string) => call<MonitorLocationInfo[]>('GET', `${mPath(ws)}/monitor-locations`),
  addLocation: (ws: string, body: { name: string; region?: string }) => call<{ location: MonitorLocationInfo; token: string }>('POST', `${mPath(ws)}/monitor-locations`, body),
  updateLocation: (ws: string, id: string, body: { name?: string; region?: string; enabled?: boolean }) => call('PATCH', `${mPath(ws)}/monitor-locations/${id}`, body),
  rotateToken: (ws: string, id: string) => call<{ token: string }>('POST', `${mPath(ws)}/monitor-locations/${id}/token`, {}),
  removeLocation: (ws: string, id: string) => call('DELETE', `${mPath(ws)}/monitor-locations/${id}`),
};

// --- AI agent testing ----------------------------------------------------------------
import type { AgentTarget as AgentTargetT, AgentSuite as AgentSuiteT, AgentRun as AgentRunT, AgentReply as AgentReplyT } from '@agentqa/types';
export type { AgentCase, AgentCaseResult, AgentCheck, AgentReply, AgentRun, AgentRunSummary, AgentSuite, AgentTarget, CheckResult, JudgedCheckKind } from '@agentqa/types';
export type PublicAgentTarget = Omit<AgentTargetT, 'secrets'> & { hasSecret: boolean };
export type AgentRunListItem = Omit<AgentRunT, 'cases'> & { failedCases: string[] };
export type AgentSuiteListItem = Omit<AgentSuiteT, 'cases'> & { caseCount: number; lastRun: AgentRunListItem | null };
export type AgentTargetInput = Partial<Omit<AgentTargetT, 'secrets' | 'secretHint' | 'id' | 'workspaceId' | 'createdAt' | 'createdBy' | 'updatedAt'>> & { secret?: string | null };
const aPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}`;
export const agentsApi = {
  info: () => call<{ checks: { rules: string[]; judged: string[] }; example: Partial<AgentSuiteT>; redTeam: Array<{ id: string; label: string; owasp?: string; description: string }> }>('GET', '/api/agent-tests/info'),
  createRedTeam: (ws: string, body: { purpose: string; org?: string; categories?: string[]; knowledge?: string; targetId?: string }) => call<AgentSuiteT>('POST', `${aPath(ws)}/agent-suites/redteam`, body),
  overview: (ws: string) => call<{ targets: PublicAgentTarget[]; suites: AgentSuiteListItem[]; runs: AgentRunListItem[]; judge: string | null }>('GET', `${aPath(ws)}/agent-tests`),
  addTarget: (ws: string, body: AgentTargetInput) => call<PublicAgentTarget>('POST', `${aPath(ws)}/agent-targets`, body),
  updateTarget: (ws: string, id: string, body: AgentTargetInput) => call<PublicAgentTarget>('PUT', `${aPath(ws)}/agent-targets/${id}`, body),
  removeTarget: (ws: string, id: string) => call('DELETE', `${aPath(ws)}/agent-targets/${id}`),
  tryTarget: (ws: string, id: string, message: string) => call<{ reply: AgentReplyT }>('POST', `${aPath(ws)}/agent-targets/${id}/try`, { message }),
  suite: (ws: string, id: string) => call<AgentSuiteT>('GET', `${aPath(ws)}/agent-suites/${id}`),
  createSuite: (ws: string, body: Record<string, unknown>) => call<AgentSuiteT>('POST', `${aPath(ws)}/agent-suites`, body),
  updateSuite: (ws: string, id: string, body: Record<string, unknown>) => call<AgentSuiteT>('PUT', `${aPath(ws)}/agent-suites/${id}`, body),
  removeSuite: (ws: string, id: string) => call('DELETE', `${aPath(ws)}/agent-suites/${id}`),
  run: (ws: string, id: string, body: { targetId?: string; release?: string; only?: string[] }) => call<AgentRunListItem>('POST', `${aPath(ws)}/agent-suites/${id}/run`, body),
  getRun: (ws: string, id: string) => call<AgentRunT>('GET', `${aPath(ws)}/agent-runs/${id}`),
  cancel: (ws: string, id: string) => call('POST', `${aPath(ws)}/agent-runs/${id}/cancel`, {}),
};

// --- AI model per workspace (docs/AI-PROVIDERS.md) ---------------------------------
export type AiProviderId = 'anthropic' | 'openai' | 'azure-openai' | 'gemini' | 'bedrock' | 'openai-compatible';
export interface AiProviderInfo { id: AiProviderId; label: string; needsBaseUrl: boolean; baseUrlHint: string; modelHint: string; keyLabel: string; keyRequired: boolean; fields: Array<'apiVersion' | 'region' | 'bearerToken' | 'aws'>; docs: string }
export interface AiSettingsInput { provider: AiProviderId; model: string; baseUrl?: string; apiVersion?: string; region?: string; jsonMode?: 'schema' | 'json' | 'prompt'; vision?: boolean }
export type AiSecretsInput = Partial<Record<'apiKey' | 'bearerToken' | 'awsAccessKeyId' | 'awsSecretAccessKey' | 'awsSessionToken', string | null>>;
export interface WorkspaceAiView {
  effective: { enabled: boolean; model: string | null; source: 'workspace' | 'studio' | 'off'; error: string | null };
  studioDefault: { model: string } | null;
  mode: 'default' | 'custom' | 'off';
  settings: AiSettingsInput | null;
  secretHints: Record<string, string>;
  updatedAt: number | null;
  canEdit: boolean;
  policy: { workspaceSettings: boolean; providers: AiProviderId[]; sharedCredentials: boolean };
  providers: AiProviderInfo[];
}
const aiPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}/ai`;
export const aiApi = {
  get: (ws: string) => call<WorkspaceAiView>('GET', aiPath(ws)),
  save: (ws: string, body: { mode: 'default' | 'off' } | ({ mode: 'custom'; secrets?: AiSecretsInput } & AiSettingsInput)) => call<WorkspaceAiView>('PUT', aiPath(ws), body),
  test: (ws: string, body?: AiSettingsInput & { secrets?: AiSecretsInput }) => call<{ ok: boolean; model: string; ms: number; reply: string }>('POST', `${aiPath(ws)}/test`, body ?? {}),
  status: (ws: string) => call<{ enabled: boolean; model: string | null; source: string }>('GET', `/api/ai/status?workspace=${encodeURIComponent(ws)}`),
};

// ---------- AI judging (jury) ----------
export type JudgingMode = 'single' | 'jury' | 'jury+escalate';
export type JudgingMemberView = { kind: 'workspace' } | { kind: 'custom'; settings: AiSettingsInput; secretHints: Record<string, string> };
export type JudgingMemberInput = { kind: 'workspace' } | ({ kind: 'custom'; secrets?: AiSecretsInput } & AiSettingsInput);
export interface CalibrationRunView {
  setup: string; judge: string; items: number; agreement: number; agreementOnDecided: number; kappa: number; falsePass: number; falseFail: number;
  heldForReview: number; hardAgreement: number; calls: number; ms: number; error?: string;
  misses: Array<{ id: string; kind: string; label: 'pass' | 'fail'; got: 'pass' | 'fail' | 'review'; reasoning: string }>;
}
export interface CalibrationReportView { at: number; set: { name: string; items: number; hard: number }; runs: CalibrationRunView[]; recommendation: string }
export interface JudgingPreset { id: string; label: string; description: string; mode: JudgingMode; seats: readonly string[]; chair: string }
export interface WorkspaceJudgingView {
  mode: JudgingMode; preset: string | null; jurors: JudgingMemberView[]; chair: JudgingMemberView | null;
  margin: number; chairConfidence: number; safetyVeto: boolean; maxCallsPerRun: number;
  effective: { judge: string; source: 'workspace' | 'studio' | 'single' | 'off'; error: string | null; workspaceModel: string | null };
  studioJury: string | null; presets: JudgingPreset[]; limits: { minJurors: number; maxJurors: number };
  calibration: CalibrationReportView | null; calibrating: { startedAt: number } | null; calibrationError: string | null;
  builtInSet: { items: number; hard: number }; canEdit: boolean; updatedAt: number | null;
}
export interface JudgingInput { mode: JudgingMode; preset?: string; jurors: JudgingMemberInput[]; chair?: JudgingMemberInput; margin: number; chairConfidence: number; safetyVeto: boolean; maxCallsPerRun: number }
export const judgingApi = {
  get: (ws: string) => call<WorkspaceJudgingView>('GET', `${aiPath(ws)}/judging`),
  save: (ws: string, body: JudgingInput) => call<WorkspaceJudgingView>('PUT', `${aiPath(ws)}/judging`, body),
  calibrate: (ws: string, set?: unknown[]) => call<{ started: boolean; setups: string[]; items: number }>('POST', `${aiPath(ws)}/judging/calibrate`, set ? { set } : {}),
  labelledSet: (ws: string) => call<unknown[]>('GET', `${aiPath(ws)}/judging/labelled-set`),
};

// ---------- release readiness ----------
export type { ReadinessCriterion, SignoffSlot, ReadinessTemplate, CriterionResult, Evaluation, Signoff, Release as ReleaseT, AuditEntry, Verdict, ReleaseStatus } from '@readiness/types';
import type { ReadinessCriterion, SignoffSlot, ReadinessTemplate, Evaluation, Release as ReleaseT, AuditEntry, Verdict, ReleaseStatus, Signoff } from '@readiness/types';
export interface ReleaseListItem {
  id: string; name: string; status: ReleaseStatus; targetDate?: string; environment?: string; createdAt: number; updatedAt: number;
  verdict: Verdict | null; headline: string; counts: Evaluation['counts'] | null;
  signoffs: Array<{ role: string; decision: 'approve' | 'reject' | null; by: string | null }>;
}
export interface ReleaseView extends Omit<ReleaseT, 'criteria'> {
  evaluation: Evaluation;
  changedSinceApproval: boolean;
  slots: Array<SignoffSlot & { users: Array<{ id: string; name: string }>; decision: Signoff | null }>;
  criteria: Array<ReadinessCriterion & { thresholdText: string }>;
  canSign: string[];
  audit: AuditEntry[];
}
export const readinessApi = {
  info: () => call<{ metrics: Record<string, { label: string; unit: string; better: string; help: string }>; defaults: { criteria: ReadinessCriterion[]; signoffs: SignoffSlot[] } }>('GET', '/api/readiness/info'),
  overview: (ws: string) => call<{ role: Role; template: ReadinessTemplate; members: Array<{ id: string; name: string; role: Role }>; releases: ReleaseListItem[] }>('GET', `${aPath(ws)}/readiness`),
  saveTemplate: (ws: string, body: { criteria: ReadinessCriterion[]; signoffs: SignoffSlot[] }) => call<ReadinessTemplate>('PUT', `${aPath(ws)}/readiness/template`, body),
  create: (ws: string, body: { name: string; description?: string; environment?: string; targetDate?: string }) => call<ReleaseView>('POST', `${aPath(ws)}/releases`, body),
  get: (ws: string, id: string) => call<ReleaseView>('GET', `${aPath(ws)}/releases/${id}`),
  waive: (ws: string, id: string, criterionId: string, reason: string) => call<ReleaseView>('POST', `${aPath(ws)}/releases/${id}/waivers`, { criterionId, reason }),
  unwaive: (ws: string, id: string, criterionId: string) => call<ReleaseView>('DELETE', `${aPath(ws)}/releases/${id}/waivers/${criterionId}`),
  confirm: (ws: string, id: string, criterionId: string, note: string, link?: string) => call<ReleaseView>('POST', `${aPath(ws)}/releases/${id}/attestations`, { criterionId, note, link: link || undefined }),
  unconfirm: (ws: string, id: string, criterionId: string) => call<ReleaseView>('DELETE', `${aPath(ws)}/releases/${id}/attestations/${criterionId}`),
  signoff: (ws: string, id: string, body: { slotId: string; decision: 'approve' | 'reject'; comment?: string; acceptRisk?: boolean }) => call<ReleaseView>('POST', `${aPath(ws)}/releases/${id}/signoffs`, body),
  setStatus: (ws: string, id: string, status: 'released' | 'cancelled' | 'open', reason?: string) => call<ReleaseView>('POST', `${aPath(ws)}/releases/${id}/status`, { status, reason }),
  verify: (ws: string) => call<{ ok: boolean; checked: number; brokenAt?: { seq: number; reason: string }; head?: string }>('GET', `${aPath(ws)}/audit/verify`),
  evidenceUrl: (ws: string, id: string) => `${aPath(ws)}/releases/${id}/evidence`,
  auditUrl: (ws: string, format: 'csv' | 'jsonl') => `${aPath(ws)}/audit?format=${format}`,
};

// ---------- stakeholder reports ----------
export type { Digest, DigestSection, DigestSchedule, ShareLink, Audience } from '@reports/types';
import type { Digest, DigestSchedule, ShareLink, Audience } from '@reports/types';
export interface DigestScheduleView extends DigestSchedule { when: string; integrations: Array<{ id: string; name: string; kind: string }> }
export interface ShareLinkView extends Omit<ShareLink, 'tokenHash'> { active: boolean; createdByName: string }
export const reportsApi = {
  info: () => call<{ audiences: Record<Audience, { label: string; description: string }>; publicUrl: boolean }>('GET', '/api/reports/info'),
  digest: (ws: string, audience: Audience, days = 7) => call<Digest & { text: string[] }>('GET', `${aPath(ws)}/reports/digest?audience=${audience}&days=${days}`),
  printUrl: (ws: string, audience: Audience, days = 7) => `${aPath(ws)}/reports/digest?audience=${audience}&days=${days}&format=html`,
  schedules: (ws: string) => call<DigestScheduleView[]>('GET', `${aPath(ws)}/digests`),
  createSchedule: (ws: string, body: { name: string; audience: Audience; cron: string; timezone: string; days: number; integrationIds: string[]; includeLink: boolean; linkDays: number }) => call<DigestSchedule>('POST', `${aPath(ws)}/digests`, body),
  removeSchedule: (ws: string, id: string) => call('DELETE', `${aPath(ws)}/digests/${id}`),
  sendNow: (ws: string, id: string) => call<{ ok: boolean; detail: string; link?: string }>('POST', `${aPath(ws)}/digests/${id}/send`),
  links: (ws: string) => call<ShareLinkView[]>('GET', `${aPath(ws)}/share-links`),
  share: (ws: string, body: { kind: 'release' | 'digest'; targetId?: string; audience?: Audience; days?: number; expiresInDays: number }) => call<ShareLinkView & { url: string; relative: boolean }>('POST', `${aPath(ws)}/share-links`, body),
  revoke: (ws: string, id: string) => call('DELETE', `${aPath(ws)}/share-links/${id}`),
};

// --- company MCP servers ----------------------------------------------------------------------
export type McpToolStateName = 'allowed' | 'off' | 'changed' | 'new' | 'gone';
export interface McpToolInfoView { name: string; title?: string; description: string; inputSchema: Record<string, unknown>; annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean } }
export interface McpToolPolicyView { tests: boolean; ai: boolean; readOnly?: boolean; pin: string; approved: McpToolInfoView; by: string; at: number }
export interface McpServerView {
  id: string; workspaceId: string; key: string; name: string; description?: string; enabled: boolean; catalogId?: string;
  transport: 'http' | 'sse' | 'stdio'; url?: string; host: string;
  auth: { kind: 'none' | 'bearer' | 'header' | 'oauth-client'; headerName?: string; tokenUrl?: string; clientId?: string; scope?: string; audience?: string };
  secretHints: Record<string, string>; timeoutSec: number; tools: McpToolInfoView[]; toolsAt?: number;
  serverInfo?: { name: string; version: string; protocolVersion: string; instructions?: string };
  policies: Record<string, McpToolPolicyView>; toolStates: Record<string, McpToolStateName>;
  lastCheck?: { at: number; ok: boolean; detail: string };
}
export interface McpServersView {
  servers: McpServerView[];
  catalog: Array<{ id: string; name: string; description: string; transport: string; key: string; added: boolean }>;
  policy: { workspaceServers: boolean; allowedHosts: string[]; limits: { servers: number; maxTimeoutSec: number } };
  authKinds: string[]; role: Role;
}
export interface McpServerInput {
  key?: string; name?: string; description?: string; url?: string; transport?: 'http' | 'sse'; enabled?: boolean; timeoutSec?: number;
  auth?: McpServerView['auth']; secrets?: Record<string, string | null>; catalogId?: string;
}
export interface McpCallView { isError: boolean; text: string; json?: unknown; other: string[]; durationMs: number }
export interface McpToolChoice { server: string; serverName: string; tool: string; title?: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean; example: string }
export interface McpGatherView {
  doc?: { id: string; title: string }; note: string; rounds: number; model: string;
  calls: Array<{ server: string; tool: string; arguments: Record<string, unknown>; why: string; ok: boolean; text: string; durationMs: number; flags: string[] }>;
}
const mcpPath = (ws: string) => `/api/workspaces/${encodeURIComponent(ws)}`;
export const mcpApi = {
  list: (ws: string) => call<McpServersView>('GET', `${mcpPath(ws)}/mcp-servers`),
  add: (ws: string, b: McpServerInput) => call<{ server: McpServerView; error?: string }>('POST', `${mcpPath(ws)}/mcp-servers`, b),
  update: (ws: string, id: string, b: McpServerInput) => call<McpServerView>('PATCH', `${mcpPath(ws)}/mcp-servers/${id}`, b),
  remove: (ws: string, id: string) => call<{ deleted: boolean }>('DELETE', `${mcpPath(ws)}/mcp-servers/${id}`),
  refresh: (ws: string, id: string) => call<McpServerView>('POST', `${mcpPath(ws)}/mcp-servers/${id}/refresh`),
  setTool: (ws: string, id: string, tool: string, b: { tests?: boolean; ai?: boolean; readOnly?: boolean }) => call<McpServerView>('PUT', `${mcpPath(ws)}/mcp-servers/${id}/tools/${encodeURIComponent(tool)}`, b),
  callTool: (ws: string, id: string, tool: string, args: string) => call<McpCallView>('POST', `${mcpPath(ws)}/mcp-servers/${id}/tools/${encodeURIComponent(tool)}/call`, { arguments: args }),
  resources: (ws: string, id: string) => call<{ resources: Array<{ uri: string; name: string; title?: string; description?: string }> }>('GET', `${mcpPath(ws)}/mcp-servers/${id}/resources`),
  tools: (ws: string, use: 'tests' | 'ai' = 'tests') => call<McpToolChoice[]>('GET', `${mcpPath(ws)}/mcp-tools?use=${use}`),
  addDoc: (ws: string, b: { server: string; tool?: string; arguments?: string; resourceUri?: string; title?: string; kind?: string }) => call<{ id: string; title: string }>('POST', `${mcpPath(ws)}/planner/docs/mcp`, b),
  gather: (ws: string, b: { goal: string; kind?: string; title?: string }) => call<McpGatherView>('POST', `${mcpPath(ws)}/planner/mcp-gather`, b),
};
