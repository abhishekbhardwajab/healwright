import { openRemembered, rememberSecrets, secretsTyped } from '../envs/remembered.js';
import { mountSiteCheckRoutes } from './sitechecks.js';
import { FeatureService, featureDefaultsFromEnv, type FeatureDefaults, type ServerFeatures } from '../features/service.js';
import { featuresInUse } from '../features/usage.js';
import { mountFeatureRoutes } from './features.js';
import os from 'node:os';
import { applyFixes, healthScore, lintSuite, lintTest } from '../lint/doctor.js';
import { normalizeRows } from '../data/csv.js';
import compression from 'compression';
import express from 'express';
import { createServer, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { RecorderSession, type InputEvent, type RecorderMode } from '../recorder/RecorderSession.js';
import { SecretVault } from '../recorder/secrets.js';
import { allowedAppsFromEnv, driverUrl } from '../desktop/app.js';
import { generateDesktopTest } from '../desktop/codegen.js';
import { adviseViolation } from '../a11y/advice.js';
import { generatePlaywrightTest } from '../codegen/playwright.js';
import { generateAppiumTest } from '../codegen/appium.js';
import { EXPORT_TARGETS, exportTest } from '../codegen/export/index.js';
import { NativeRecorderSession } from '../mobile/NativeRecorderSession.js';
import { createEngine, type Engine } from '../replay/engines.js';
import { listDevices, parseDeviceOverride } from '../mobile/devices.js';
import { appiumServersForDisplay, isNativeMobile } from '../mobile/appium.js';
import { allowedWebDriverUrls, checkStudioWebDriverTarget, resolveWebDriverUrl, webDriverServersForDisplay } from '../replay/webdriverTarget.js';
import { sanitizeTargetFields } from '../mobile/settings.js';
import { openStore, storageFromEnv, type StorageKind } from '../store/open.js';
import { newestFirst, pageOf } from '../store/page.js';
import { testListItem } from '../model/testList.js';
import { FileSnapshotStore, type SnapshotStore } from '../visual/store.js';
import { LocalKeyProvider, type KeyProvider } from '../store/crypto.js';
import { applyPendingRestore, BACKUP_DEFAULTS, backupDir, backupsFromEnv, BackupService, type BackupsConfig } from '../backup/backups.js';
import { RateLimiter, isExpensive, type RateLimitConfig } from './rateLimit.js';
import type { IncomingMessage } from 'node:http';
import { normalizeAction, normalizeActions, normalizeName, normalizeVariables } from '../model/validate.js';
import { newId, describeAction, type Action, type Execution, type ExecutionOptions, type TestCase } from '../model/actions.js';
import { decideRetry, retryDelayFor, isRetryOn, MAX_RETRIES, MAX_RETRY_DELAY_MS, type RetryPolicy } from '../triage/retry.js';
import { sanitizeQuarantine } from '../model/quarantine.js';
import { BROWSER_CHANNELS, browserInfo, browserInstalled, browserLabel, channelInfo, channelInstallHint, channelInstalled, channelLabel, closeBrowser, isBrowserChannel, isBrowserName, liveBrowserAvailable, playwrightVersion } from '../recorder/browser.js';
import type { AiModel } from '../ai/types.js';
import { AiUnavailableError } from '../ai/types.js';
import { aiFromEnv } from '../ai/config.js';
import { AiResolver, aiPolicyFromEnv, type AiPolicy } from '../ai/resolver.js';
import { mountAiRoutes } from './ai.js';
import { juryFromEnv } from '../ai/jury-config.js';
import { makeJuryJudge, type JuryOptions } from '../agentqa/jury.js';
import { proposeEdit, applyHealProposal, type EditProposal } from '../ai/edit.js';
import { snapshotFrame } from '../ai/heal.js';
import { autoHealPolicyFromEnv, selectAutoApplicable, type AutoHealPolicy } from '../ai/guard.js';
import { Access, HttpError, notFound } from '../team/access.js';
import { GridHub, gridOptionsFromEnv } from '../grid/hub.js';
import { relaysFromEnv } from '../grid/nodes.js';
import { handlePlaywrightUpgrade, mountGridApi, mountGridWebDriver } from '../grid/routes.js';
import { PLAYWRIGHT_PATH, PlaywrightGateway, PlaywrightServers, playwrightServersFromEnv } from '../grid/playwright.js';
import { FileGridStore, type GridSessionStore } from '../grid/store.js';
import type { GridOptions } from '../grid/types.js';
import { AUTH_MODES, LocalAuthProvider, NoAuthProvider, ProxyAuthProvider, SsoAuthProvider, type AuthMode, type AuthProvider, type Principal, type ProxyAuthOptions } from '../team/auth.js';
import { SsoService, type SsoServiceOptions } from '../team/sso/service.js';
import { ssoFromEnv } from '../team/sso/config.js';
import { mountSsoRoutes } from './sso.js';
import type { Role } from '../team/types.js';
import { mountTeamRoutes } from './team.js';
import { DEFAULT_EXTENSION_ORIGINS, mountRecordingRoutes } from './recordings.js';
import { cursorParam, DEFAULT_MINUTES_PER_HEAL, intParam, mountInsightsRoutes, NEXT_CURSOR } from './insights.js';
import { LogService } from '../logs/service.js';
import { connectorRegistry } from '../logs/connectors/index.js';
import type { LogConnector } from '../logs/types.js';
import { mountLogRoutes } from './logs.js';
import { mountMcpRoutes, type McpPolicy } from './mcp.js';
import { catalogFromEnv, McpService } from '../mcp/service.js';
import type { McpCatalogEntry } from '../mcp/types.js';
import { MCP_LIMITS } from '../mcp/types.js';
import { toolBlocked } from '../mcp/tools.js';
import { runFromExecution } from '../insights/history.js';
import { mountIntegrationRoutes } from './integrations.js';
import { environmentForRun, mountEnvironmentRoutes } from './environments.js';
import { mountCodeProjectRoutes } from './code-project.js';
import { exceptionPolicyForRun, exceptionRulesOr400, mountExceptionRoutes, workspaceFlows } from './exceptions.js';
import { resolveRecoveryFlows } from '../flows/resolve.js';
import { applyEnvironment } from '../envs/apply.js';
import { mountFlowRoutes } from './flows.js';
import { mountDataSetRoutes } from './datasets.js';
import { FlowError, resolveFlows, flowUsers } from '../flows/resolve.js';
import { SessionCache } from '../flows/sessions.js';
import { NETWORK_PRESETS, NetworkRuleError, checkNetworkRules } from '../network/rules.js';
import { mountBugRoutes } from './bugs.js';
import { mountDefectRoutes } from './defects.js';
import { mountPlannerRoutes } from './planner.js';
import { mountWriterRoutes } from './writer.js';
import { SlowServer } from '../ci/prove.js';
import { AlertService } from '../integrations/alerts.js';
import { mountScriptRoutes } from './scripts.js';
import { AGENT_PATH, mountMonitorRoutes } from './monitors.js';
import { MonitorService } from '../monitor/service.js';
import { mountAgentRoutes } from './agents.js';
import { mountReadinessRoutes } from './readiness.js';
import { mountReportRoutes } from './reports.js';
import { AgentTestService } from '../agentqa/service.js';
import { makeJudge } from '../agentqa/judge.js';
import { resolveEnvironment } from '../envs/secrets.js';
import { ScriptService } from '../scripts/service.js';
import { DockerExecutor, LocalProcessExecutor, type DockerExecutorOptions, type ScriptExecutor } from '../scripts/executor.js';
import { FileSuiteSourceStore, type SuiteSourceStore } from '../scripts/sources.js';
import { issueToken } from '../team/auth.js';
import { createHttpClient } from '../integrations/http.js';
import { BUILTIN_PROVIDERS } from '../integrations/providers/index.js';
import type { IntegrationProvider } from '../integrations/types.js';
import { browserNetworkFromEnv, type BrowserNetworkPolicy } from '../net/browserGuard.js';

/** Browser viewports are clamped: a huge one costs the server gigabytes of memory per page. */
export function clampViewport(v: unknown, fallback = { width: 1280, height: 800 }): { width: number; height: number } {
  const o = (v && typeof v === 'object' ? v : {}) as { width?: unknown; height?: unknown };
  const dim = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(Math.max(Math.round(x), 200), 4000) : d);
  return { width: dim(o.width, fallback.width), height: dim(o.height, fallback.height) };
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** Drops keys whose value is undefined, so a cleared setting is not stored as a key. */
function definedOnly<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
const ROOT = path.resolve(here, '../..');

export interface ServerConfig {
  /** What a workspace that has not chosen starts with: 'recommended' (the studio) or 'all' (default when embedded). See docs/FEATURES.md. */
  featureDefaults?: FeatureDefaults;
  /** Ask new people whether they want the simple view (the CLI turns it on; embedded studios open on all tools). */
  welcome?: boolean;
  /** Windows desktop runs: apps the server may launch (default WINDOWS_APPS; empty = off) and the driver URL (default WINDOWS_DRIVER_URL). */
  windows?: { allowedApps?: string[]; driverUrl?: string };
  port: number;
  dataDir: string;
  /** Baseline images for visual snapshot steps. Default: files under <dataDir>/snapshots. A hosted deployment passes an object-storage adapter. */
  snapshots?: SnapshotStore;
  /** Interface to bind. Defaults to loopback (127.0.0.1); set to 0.0.0.0 to expose on the network. */
  host?: string;
  /** Optional bearer token required on API + WS in single-user mode (auth "none"). */
  token?: string;
  /**
   * Sign-in. "none" (default): single local user, no accounts, STUDIO_TOKEN gates access.
   * "local": email + password accounts in the store (plus SSO buttons when `sso` is set).
   * "sso": single sign-on only (Google, Microsoft, any OIDC issuer; see `sso`).
   * "proxy": identity from an authenticating reverse proxy (see proxyAuth).
   * Or pass any AuthProvider.
   */
  auth?: AuthMode | AuthProvider;
  proxyAuth?: ProxyAuthOptions;
  /**
   * Single sign-on connectors and who may sign in (src/team/sso). Used with
   * auth "sso" or "local". Pass options, or a ready SsoService (a hosted
   * deployment builds one per tenant, next to that tenant's Store).
   */
  sso?: SsoServiceOptions | SsoService;
  /** Lets the first admin account be created from another machine (local auth). */
  setupToken?: string;
  /**
   * Extra hostnames allowed in the Host header (defence against DNS rebinding).
   * Loopback names are always allowed; add the public hostname when binding to a network interface.
   */
  allowedHosts?: string[];
  /**
   * Browser-extension origins (chrome-extension://<id>) allowed to call the API
   * cross-origin, so the healwright Chrome extension can save recordings. They
   * still need a signed-in caller (API token). Default: the bundled extension's
   * fixed id; [] turns extension access off.
   */
  extensionOrigins?: string[];
  /** Recordings open at once (default two per CPU core, at least 4; MAX_RECORDINGS). */
  maxSessions?: number;
  /** Studio runs kept in full, newest first (default STUDIO_RUNS_KEEP, else 5,000); Infinity keeps all. Run history is kept separately. */
  keepRuns?: number;
  maxExecutions?: number;
  /** Runs that may wait for a free slot (default 200) and per workspace (default 50); past that, 429. */
  maxQueuedExecutions?: number;
  maxQueuedPerWorkspace?: number;
  executionTimeoutMs?: number;
  /** Where the studio keeps its data: a SQLite database (default) or one JSON file. */
  storage?: StorageKind;
  /**
   * Encrypt the studio's data at rest (AES-256-GCM). Default true. The key comes from
   * `keys`, else DATA_KEY, else a key file created in the data folder.
   */
  encryptAtRest?: boolean;
  /** Key provider for encryption at rest (per-tenant KMS in a hosted deployment). */
  keys?: KeyProvider;
  /** Key scope (tenant) for the store. Default "default". */
  tenant?: string;
  /** Rate limits for API and WebSocket; false turns them off. Defaults in rateLimit.ts. */
  rateLimit?: Partial<RateLimitConfig> | false;
  /** What requests are counted against. Default: the signed-in person, else the client address. A hosted deployment returns the tenant id. */
  rateLimitKey?: (req: IncomingMessage) => string;
  /** Limits on what "auto" healing may apply without review. Default from env (AI_AUTO_HEAL_*). */
  autoHeal?: AutoHealPolicy;
  /**
   * The studio's default AI model (healing, editing, planning, ...). undefined = from env
   * (AI_PROVIDER/AI_MODEL, or whichever provider has credentials; see docs/AI-PROVIDERS.md); null = none.
   * Workspaces may choose their own provider and model unless aiPolicy says otherwise.
   */
  ai?: AiModel | null;
  /** What workspaces may choose for AI. Default from env (AI_WORKSPACE_SETTINGS, AI_ALLOWED_PROVIDERS, AI_ALLOWED_HOSTS, AI_WORKSPACE_SHARED_CREDENTIALS). */
  aiPolicy?: Partial<AiPolicy>;
  /** The studio's jury for AI agent tests. Undefined: from AI_JUDGING… when `ai` is also unset; null: none. */
  jury?: Omit<JuryOptions, 'random'> | null;
  /** Dashboard: minutes saved per accepted heal. Default HEAL_MINUTES_SAVED, else 15. */
  minutesPerHeal?: number;
  /**
   * What the recording and replay browsers may reach. Default: BROWSER_NETWORK env ("default":
   * anything but cloud metadata; "public": no private or loopback addresses). See src/net/browserGuard.ts.
   */
  browserNetwork?: BrowserNetworkPolicy;
  /** Alerts to Slack, Teams, Jira and webhooks. false turns the feature off. See docs/INTEGRATIONS.md. */
  integrations?: IntegrationsConfig | false;
  /** QA test planner. false turns it off. */
  planner?: PlannerConfig | false;
  /** Server logs during runs (Splunk, Loki, Datadog, Elasticsearch, any JSON API). false turns it off. See docs/LOGS.md. */
  logs?: LogsConfig | false;
  /**
   * The WebDriver grid at /wd/hub (Selenium, WebdriverIO, Appium clients in
   * any language). Default from GRID_* env (see docs/GRID.md); false turns it off.
   */
  grid?: (GridOptions & { store?: GridSessionStore; playwrightServers?: Record<string, string> }) | false;
  /** Script suites (existing tests in any language, on demand and on a schedule). Default: off (see scriptsFromEnv). */
  scripts?: ScriptsConfig | false;
  /** Synthetic monitors (one action N times, from several locations at once). Default from MONITOR_* env; false turns them off. See docs/MONITORING.md. */
  monitors?: MonitorsConfig | false;
  /** Weekly website check-ups: how often to look for due ones (0 = only when tick() is called), and the clock. */
  siteChecks?: { tickMs?: number; now?: () => number };
  /** Company MCP servers (tool steps in tests, context for the AI). Default from MCP_* env; false turns them off. See docs/MCP.md. */
  mcp?: McpConfig | false;
  /** AI agent testing (Copilot Studio over Direct Line, OpenAI-compatible and custom chat APIs). false turns it off. See docs/AGENT_TESTING.md. */
  agentTests?: AgentTestsConfig | false;
  /** Automatic backups of the data folder. Off unless set (the CLI turns them on; see docs/BACKUPS.md). */
  backups?: BackupsConfig | false;
  /** Stakeholder digests: scheduler tick (default 30 s; 0 = off, tests call reports.tick()). */
  reports?: { tickMs?: number };
}

/** AI agent testing. See docs/AGENT_TESTING.md. */
export interface AgentTestsConfig {
  /** Lower-case "host" or "host:port" agents may use on a private network (and over http). Default AGENT_ALLOWED_HOSTS, else INTEGRATION_ALLOWED_HOSTS. */
  allowedHosts?: string[];
  /** Runs at once. Default 4. */
  maxRunning?: number;
  /** Direct Line poll interval in ms (tests). */
  pollMs?: number;
}

/** Company MCP servers. See docs/MCP.md. */
export interface McpConfig {
  /** Private hosts ("host" or "host:port") workspace servers may reach, also over http (MCP_ALLOWED_HOSTS). */
  allowedHosts?: string[];
  /** false: workspaces can only pick servers from the catalog (MCP_WORKSPACE_SERVERS=off). Default true. */
  workspaceServers?: boolean;
  /** Servers the operator offers every workspace, stdio commands included (MCP_SERVERS_FILE). */
  catalog?: McpCatalogEntry[];
}

/** MCP settings from the environment. */
export function mcpFromEnv(env: NodeJS.ProcessEnv = process.env): McpConfig | false {
  if (env.MCP === 'off') return false;
  return {
    allowedHosts: env.MCP_ALLOWED_HOSTS?.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    workspaceServers: env.MCP_WORKSPACE_SERVERS !== 'off' && env.MCP_WORKSPACE_SERVERS !== 'false',
    catalog: catalogFromEnv(env),
  };
}

/** Synthetic monitors. See docs/MONITORING.md. */
export interface MonitorsConfig {
  /** false: the studio does not run monitors itself, only agents do (MONITOR_LOCAL=off). Default true. */
  local?: boolean;
  /** Studio-location jobs at once; more wait in a queue. Default MONITOR_MAX_LOCAL, else 2. */
  maxLocalRunning?: number;
  /** Iterations the studio's own location runs at once per job. Default MONITOR_LOCAL_CONCURRENCY, else the monitor limit. */
  maxLocalConcurrency?: number;
  /** An agent that does not take a job within this long is reported offline. Default 60 s. */
  pickupTimeoutMs?: number;
  /** Lead time so all locations start at the same moment. Default 3 s. */
  startLeadMs?: number;
  /** Longest an agent's poll is held open. Default 25 s. */
  pollMs?: number;
  /** Scheduler tick; 0 = off. Default 20 s. */
  tickMs?: number;
}

export function monitorsFromEnv(env: NodeJS.ProcessEnv = process.env): MonitorsConfig | false {
  if ((env.MONITORS ?? '').toLowerCase() === 'off') return false;
  const n = Number(env.MONITOR_MAX_LOCAL);
  const c = Number(env.MONITOR_LOCAL_CONCURRENCY);
  return { local: (env.MONITOR_LOCAL ?? '').toLowerCase() !== 'off', ...(Number.isInteger(n) && n > 0 ? { maxLocalRunning: n } : {}), ...(Number.isInteger(c) && c > 0 ? { maxLocalConcurrency: c } : {}) };
}

/** Script suites: existing tests in any language, run here and on a schedule. See docs/SCRIPTS.md. */
export interface ScriptsConfig {
  /** "docker" (a container per run), "local" (a child process on this machine), or your own executor. */
  executor: 'docker' | 'local' | ScriptExecutor;
  docker?: DockerExecutorOptions;
  /** Where uploaded suite files are kept. Default: <dataDir>/suites. */
  sources?: SuiteSourceStore;
  /** Suite runs at once. Default SCRIPTS_MAX_RUNNING, else 2. */
  maxRunning?: number;
  /** Scheduler tick in ms; 0 turns schedules off (tests). Default 20 s. */
  tickMs?: number;
  /** Grid address as runs see it. Default: http://127.0.0.1:<port>/wd/hub for local runs; none for docker unless SCRIPTS_GRID_URL is set. */
  gridUrl?: string;
  /** Host variables runs also see (e.g. a proxy). */
  passEnv?: string[];
  /** Private git hosts runs may clone from. */
  gitAllowedHosts?: string[];
  maxUploadBytes?: number;
  maxTimeoutMinutes?: number;
}

/** Script suites from SCRIPTS_* env. Off unless asked for, except for one person on their own machine. */
export function scriptsFromEnv(opts: { loopback: boolean; authMode: string }): ScriptsConfig | false {
  const mode = (process.env.SCRIPTS ?? (opts.loopback && opts.authMode === 'none' ? 'local' : 'off')).toLowerCase();
  if (mode === 'off' || mode === 'false') return false;
  if (mode !== 'docker' && mode !== 'local') throw new Error('SCRIPTS must be docker, local or off');
  if (mode === 'local' && (!opts.loopback || opts.authMode !== 'none') && process.env.SCRIPTS_ALLOW_LOCAL !== 'true') {
    throw new Error('SCRIPTS=local runs suite commands on this machine without isolation. On a shared studio use SCRIPTS=docker, or set SCRIPTS_ALLOW_LOCAL=true if every workspace owner is trusted with this machine.');
  }
  const list = (v?: string) => v?.split(',').map((x) => x.trim()).filter(Boolean);
  return {
    executor: mode,
    docker: {
      bin: process.env.SCRIPTS_DOCKER_BIN, memory: process.env.SCRIPTS_DOCKER_MEMORY, cpus: process.env.SCRIPTS_DOCKER_CPUS,
      network: process.env.SCRIPTS_DOCKER_NETWORK, user: process.env.SCRIPTS_DOCKER_USER, addHosts: list(process.env.SCRIPTS_DOCKER_ADD_HOSTS),
    },
    maxRunning: Number(process.env.SCRIPTS_MAX_RUNNING) > 0 ? Number(process.env.SCRIPTS_MAX_RUNNING) : undefined,
    gridUrl: process.env.SCRIPTS_GRID_URL,
    passEnv: list(process.env.SCRIPTS_PASS_ENV),
    gitAllowedHosts: list(process.env.SCRIPTS_GIT_ALLOWED_HOSTS),
    maxUploadBytes: Number(process.env.SCRIPTS_MAX_UPLOAD_MB) > 0 ? Number(process.env.SCRIPTS_MAX_UPLOAD_MB) * 1048576 : undefined,
    maxTimeoutMinutes: Number(process.env.SCRIPTS_MAX_TIMEOUT_MINUTES) > 0 ? Number(process.env.SCRIPTS_MAX_TIMEOUT_MINUTES) : undefined,
  };
}

export interface LogsConfig {
  /** Hosts ("host" or "host:port") log sources may reach on a private network or over http. Default: the integrations' allow-list. */
  allowedHosts?: string[];
  /** More kinds of logging tool. */
  connectors?: LogConnector[];
  /** Longest wait for late log lines after a run. Default 10 s. */
  maxWaitMs?: number;
}

export interface PlannerConfig {
  /**
   * Hosts ("host" or "host:port") the Confluence import may reach on a private
   * network (a self-hosted Confluence). Public https hosts need no entry.
   * Default: the integrations allow-list.
   */
  allowedHosts?: string[];
  /** Set false to turn Confluence import off (PDF and text still work). */
  confluence?: boolean;
}

export interface IntegrationsConfig {
  /** Extra providers next to the built-in ones (same kind replaces a built-in). */
  providers?: IntegrationProvider[];
  /** Hosts ("host" or "host:port") integrations may reach even on a private network, e.g. a self-hosted Jira. */
  allowedHosts?: string[];
  /** The studio's public address, for "Open dashboard" links in alerts. */
  publicUrl?: string;
  /** Waits between delivery attempts. Default [2000, 10000]. */
  retryDelaysMs?: number[];
  /** Outbound request timeout. Default 10 s. */
  timeoutMs?: number;
}

/**
 * Serves a request that arrived as an upgrade offer (h2c) as a normal
 * HTTP/1.1 request. Node hands such requests to the 'upgrade' event with the
 * body still unread on the socket, so the body is read here (Content-Length
 * only), handed to the routes as the body parsers would, and the
 * connection closes after the answer.
 */
function answerOverHttp1(server: import('node:http').Server, req: IncomingMessage, socket: Duplex, head: Buffer) {
  const length = Number(req.headers['content-length'] ?? 0);
  if (req.headers['transfer-encoding'] || !Number.isFinite(length) || length < 0 || length > 64 * 1024 * 1024) { socket.destroy(); return; }
  delete req.headers.upgrade;
  delete req.headers['http2-settings'];
  req.headers.connection = 'close';
  const chunks: Buffer[] = head.length ? [head] : [];
  let got = head.length;
  const done = () => {
    socket.removeListener('data', onData);
    const res = new ServerResponse(req);
    res.shouldKeepAlive = false;
    res.assignSocket(socket as import('node:net').Socket);
    res.on('finish', () => { res.detachSocket(socket as import('node:net').Socket); socket.end(); });
    const body = Buffer.concat(chunks).subarray(0, length);
    // The request stream is spent: hand the body over the way the body parsers leave it (they skip requests marked _body).
    const r = req as IncomingMessage & { _body?: boolean; body?: unknown };
    r._body = true;
    if (/^\/(wd\/hub|session|status)(\/|$|\?)/.test(req.url ?? '')) r.body = body;
    else { try { r.body = body.length && /json/i.test(String(req.headers['content-type'])) ? JSON.parse(body.toString('utf8')) : {}; } catch { r.body = {}; } }
    server.emit('request', req, res);
  };
  const onData = (d: Buffer) => { chunks.push(d); got += d.length; if (got >= length) done(); };
  if (got >= length) done();
  else socket.on('data', onData);
}

/** Studio runs at once by default: MAX_EXECUTIONS, else two per CPU core (at least 4). Measured in docs/PARALLEL.md. */
export function defaultMaxExecutions(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MAX_EXECUTIONS);
  if (Number.isInteger(n) && n > 0) return n;
  return Math.max(4, 2 * os.cpus().length);
}

/** Recordings open at once by default: MAX_RECORDINGS, else two per CPU core (at least 4). Measured in docs/LOAD_TEST.md. */
export function defaultMaxRecordings(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MAX_RECORDINGS);
  if (Number.isInteger(n) && n > 0) return n;
  return Math.max(4, 2 * os.cpus().length);
}

/** STUDIO_RUNS_KEEP: a whole number above 0, or "all". A typo stops the start: guessing could delete runs. */
export function keepRunsFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const v = env.STUDIO_RUNS_KEEP?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'all') return Infinity;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`STUDIO_RUNS_KEEP must be a whole number above 0, or "all" (got "${env.STUDIO_RUNS_KEEP}")`);
  return n;
}

type Authed = express.Request & { principal?: Principal };

export async function startServer(cfg: ServerConfig) {
  const artifactsDir = path.join(cfg.dataDir, 'artifacts');
  const snapshots: SnapshotStore = cfg.snapshots ?? new FileSnapshotStore(path.join(cfg.dataDir, 'snapshots'));
  const tenantId = cfg.tenant ?? 'default';
  const uploadsDir = path.join(cfg.dataDir, 'uploads');
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(uploadsDir, { recursive: true });
  const restore = await applyPendingRestore(cfg.dataDir);
  if (restore) console.log(`Restored backup ${restore.restored}.${restore.saved ? ` The data it replaced is in backup ${restore.saved}.` : ''}`);
  const keys = cfg.encryptAtRest === false ? null : cfg.keys ?? new LocalKeyProvider(cfg.dataDir);
  const store = openStore(cfg.dataDir, {
    storage: cfg.storage, keys, scope: cfg.tenant, keepExecutions: cfg.keepRuns ?? keepRunsFromEnv(),
    // The screenshots of cleaned-up runs, one folder at a time so thousands do not compete with people using the studio.
    onExecutionsRemoved: (ids) => {
      console.log(`Cleaned up the details of ${ids.length} old studio run(s); their results stay in the run history.`);
      void (async () => { for (const id of ids) if (/^exec-[\w-]+$/.test(id)) await rm(path.join(artifactsDir, id), { recursive: true, force: true }).catch(() => {}); })();
    },
  });
  const backups = cfg.backups ? new BackupService({ ...cfg.backups, dataDir: cfg.dataDir, flush: () => store.flushNow(), countTests: () => store.listTests().length }) : undefined;
  const auth: AuthProvider = typeof cfg.auth === 'object' ? cfg.auth
    : cfg.auth === 'local' ? new LocalAuthProvider(store)
    : cfg.auth === 'sso' ? new SsoAuthProvider(store)
    : cfg.auth === 'proxy' ? new ProxyAuthProvider(store, cfg.proxyAuth)
    : new NoAuthProvider(store, cfg.token);
  const sso = cfg.sso instanceof SsoService ? cfg.sso : cfg.sso ? new SsoService(store, cfg.sso) : undefined;
  const ssoOn = !!sso?.enabled && (auth.mode === 'local' || auth.mode === 'sso');
  if (auth.mode === 'sso' && !sso?.enabled) throw new Error('auth "sso" needs at least one SSO connector (sso.connectors)');
  const access = new Access(store);
  access.bootstrap(auth.mode === 'none' ? NoAuthProvider.ensureLocalUser(store).id : 'system');
  const limiter = cfg.rateLimit === false ? undefined : new RateLimiter(cfg.rateLimit);
  // Each signed-in person has their own allowance, so an office, VPN or proxy sharing one address does not
  // share one person's. Callers who are not signed in (password guessing) count per address.
  const limitKey = (req: IncomingMessage, p?: Principal | null): string =>
    cfg.rateLimitKey ? cfg.rateLimitKey(req) : p && auth.mode !== 'none' ? `user:${p.user.id}` : req.socket.remoteAddress ?? 'unknown';
  const maxRecordings = cfg.maxSessions ?? defaultMaxRecordings();
  const sessions = new Map<string, RecorderSession | NativeRecorderSession>();
  /** Which workspace each recording session belongs to, and who started it. */
  const sessionMeta = new Map<string, { workspaceId: string; userId: string; target: Pick<TestCase, 'platform' | 'app' | 'device'> }>();
  const runs = new Map<string, Engine>();
  /** Runs someone pressed Stop on: no whole-test retry follows them. */
  const stopRequested = new Set<string>();
  let closing = false;
  /**
   * Studio runs: maxRunning at once (default two per CPU core, at least 4; MAX_EXECUTIONS or
   * cfg.maxExecutions), the rest wait first come, first served, up to maxQueued
   * (MAX_QUEUED_EXECUTIONS, default 200; 50 per workspace so one team cannot fill it).
   * Before, the third run at once was refused. See docs/PARALLEL.md.
   */
  const maxRunning = cfg.maxExecutions ?? defaultMaxExecutions();
  const maxQueued = cfg.maxQueuedExecutions ?? (Number(process.env.MAX_QUEUED_EXECUTIONS) > 0 ? Number(process.env.MAX_QUEUED_EXECUTIONS) : 200);
  const maxQueuedPerWorkspace = Math.min(maxQueued, cfg.maxQueuedPerWorkspace ?? 50);
  const runQueue: Array<{ id: string; workspaceId: string; begin: () => void }> = [];
  let activeRuns = 0;
  const pumpRuns = () => { while (activeRuns < maxRunning && runQueue.length) runQueue.shift()!.begin(); };
  const vaults = new Map<string, SecretVault>(); // testId -> in-memory secrets
  const windowsApps = cfg.windows?.allowedApps ?? allowedAppsFromEnv();
  const windowsDriverUrl = cfg.windows?.driverUrl ?? driverUrl();
  // Integration secrets are always sealed, even when the rest of the data is not encrypted.
  const secretKeys = keys ?? new LocalKeyProvider(cfg.dataDir);
  // AI: the studio default from the environment, and each workspace's own choice on top (see docs/AI-PROVIDERS.md).
  const aiPolicy: AiPolicy = { ...aiPolicyFromEnv(), ...cfg.aiPolicy };
  const studioAi = cfg.ai === undefined ? aiFromEnv() : cfg.ai ?? undefined;
  let studioJury: Omit<JuryOptions, 'random'> | undefined;
  if (cfg.jury !== undefined) studioJury = cfg.jury ?? undefined;
  else if (cfg.ai === undefined) {
    // A jury mistake is reported once and leaves one judge in place, like a bad AI setting.
    try { studioJury = juryFromEnv(process.env, studioAi); } catch (e) { console.warn(`AI jury is off: ${(e as Error).message}`); }
  }
  // Which features each workspace uses. The availability of server-wide parts is filled in as they start.
  const serverFeatures: ServerFeatures = {};
  const features = new FeatureService({ store, defaults: cfg.featureDefaults ?? 'all', server: serverFeatures });
  const aiResolver = new AiResolver({
    allowed: (ws) => features.on(ws, 'ai'), juryAllowed: (ws) => features.on(ws, 'jury'),
    store, keys: secretKeys, tenant: cfg.tenant ?? 'default', policy: aiPolicy, studioJury,
    fallback: studioAi,
    // Workspace endpoints: public https only, unless the operator allow-listed a private host (an Ollama box).
    http: createHttpClient({ allowedHosts: aiPolicy.allowedHosts, timeoutMs: 10 * 60_000 }),
    warn: (m) => console.warn(m),
  });
  const aiFor = (workspaceId: string | undefined) => aiResolver.forWorkspace(workspaceId);
  /** The judge for one agent-test run: the workspace's jury when it has one, else its AI model, else rules. */
  const judgeFor = (workspaceId: string | undefined) => {
    const j = aiResolver.judging(workspaceId);
    return j.options ? makeJuryJudge(j.options) : makeJudge(aiFor(workspaceId));
  };
  const ic = cfg.integrations === false ? undefined : cfg.integrations ?? {};
  const outbound = ic ? createHttpClient({ allowedHosts: ic.allowedHosts, timeoutMs: ic.timeoutMs }) : undefined;
  const alerts = ic && outbound ? new AlertService({
    allowed: (ws) => features.on(ws, 'alerts'),
    store, tenant: cfg.tenant ?? 'default', keys: secretKeys, http: outbound, publicUrl: ic.publicUrl, retryDelaysMs: ic.retryDelaysMs,
    providers: [...BUILTIN_PROVIDERS.filter((b) => !ic.providers?.some((p) => p.kind === b.kind)), ...(ic.providers ?? [])],
    // A Jira issue filed for a failure teaches server logs which error it is about.
    onIssueFiled: (ws, t, key, url) => {
      const r = store.getRun(t.runId);
      if (r?.logs && logService) logService.learnFromIssue(ws, r.logs.errors, r.failedStep, key, url, 'jira', 'jira-alert');
    },
  }) : undefined;
  // Server logs: read the workspace's logging tools after each run (LOGS=off or logs: false turns it off).
  const lc = cfg.logs === false ? undefined : cfg.logs ?? {};
  const logHttp = lc ? createHttpClient({ allowedHosts: lc.allowedHosts ?? ic?.allowedHosts, timeoutMs: 15_000 }) : undefined;
  const logService = lc && logHttp ? new LogService({
    allowed: (ws) => features.on(ws, 'logs'),
    store, keys: secretKeys, tenant: cfg.tenant ?? 'default', maxWaitMs: lc.maxWaitMs, http: logHttp,
    connectors: connectorRegistry(lc.connectors),
    warn: (m) => console.warn(m),
  }) : undefined;
  // Company MCP servers: workspace servers reach public https only, unless the operator allow-listed a private host.
  const mcpCfg = cfg.mcp === false ? undefined : (cfg.mcp ?? mcpFromEnv()) || undefined;
  const mcpPolicy: McpPolicy = { workspaceServers: mcpCfg?.workspaceServers !== false, allowedHosts: mcpCfg?.allowedHosts ?? [] };
  const mcpService = mcpCfg ? new McpService({
    store, keys: secretKeys, tenant: cfg.tenant ?? 'default', catalog: mcpCfg.catalog,
    http: createHttpClient({ allowedHosts: mcpPolicy.allowedHosts, timeoutMs: MCP_LIMITS.maxTimeoutSec * 1000 }),
  }) : undefined;
  /** Passwords this test may use because somebody asked to have them remembered. */
  const rememberedFor = (t: TestCase) => (features.on(t.projectId, 'remember') ? openRemembered(secretKeys, cfg.tenant ?? 'default', store.getRemembered(t.id), t) : {});
  /** What a run or recording of this test knows: values typed since the studio started, then remembered ones. */
  const vaultFor = (t: TestCase): SecretVault => {
    const v = new SecretVault();
    for (const [name, r] of Object.entries(rememberedFor(t))) v.setBound(name, r.value, r.origins);
    const typed = vaults.get(t.id);
    if (typed) v.mergeFrom(typed);
    return v;
  };
  const edits = new Map<string, EditProposal>();
  const network = cfg.browserNetwork ?? browserNetworkFromEnv();
  // Synthetic monitors: the studio is one location, agents (`healwright agent`) are the others.
  const monitorCfg = cfg.monitors === false ? undefined : cfg.monitors ?? monitorsFromEnv();
  const monitorService = monitorCfg ? new MonitorService({
    allowed: (ws) => features.on(ws, 'monitors'),
    store, network, localLocation: monitorCfg.local !== false, maxLocalRunning: monitorCfg.maxLocalRunning, maxLocalConcurrency: monitorCfg.maxLocalConcurrency, pickupTimeoutMs: monitorCfg.pickupTimeoutMs,
    startLeadMs: monitorCfg.startLeadMs, tickMs: monitorCfg.tickMs, alerts, publicUrl: ic?.publicUrl, workDir: path.join(cfg.dataDir, 'monitor-runs'),
    environment: (ws, id) => { const e = store.getEnvironment(id); return e && e.workspaceId === ws ? resolveEnvironment(secretKeys, tenantId, e) : undefined; },
    resolveTest: (t) => resolveFlows(t, (id) => { const f = store.getTest(id); return f && f.projectId === t.projectId ? f : undefined; }),
    remembered: (t) => rememberedFor(t),
    broadcast: (ws, msg) => broadcastTo(ws, msg),
  }) : undefined;
  // AI agent testing: conversations with chat agents, checked turn by turn.
  const agentCfg = cfg.agentTests === false || process.env.AGENT_TESTS === 'off' ? undefined : cfg.agentTests ?? {};
  const agentHttp = agentCfg ? createHttpClient({ allowedHosts: agentCfg.allowedHosts ?? process.env.AGENT_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean) ?? ic?.allowedHosts, timeoutMs: 60_000 }) : undefined;
  const agentService = agentCfg && agentHttp ? new AgentTestService({ store, keys: secretKeys, tenant: tenantId, http: agentHttp, maxRunning: agentCfg.maxRunning, pollMs: agentCfg.pollMs, judgeFor }) : undefined;
  /** Saved sign-ins of shared steps marked "reuse session" (memory only). */
  const flowSessions = new SessionCache();
  /** The test with its shared steps filled in. Flows come only from the test's own workspace. */
  const withFlows = (t: TestCase): TestCase => {
    try { return resolveFlows(t, (id) => { const f = store.getTest(id); return f && f.projectId === t.projectId ? f : undefined; }); }
    catch (e) { if (e instanceof FlowError) throw new HttpError(400, e.message); throw e; }
  };

  const app = express();
  app.disable('x-powered-by');

  // --- request-origin guard (CSRF / DNS-rebinding / cross-site WebSocket) -----
  // The studio serves its UI and API from one origin, so a legitimate browser
  // request is same-origin. We (a) pin the Host header to an allow-list so a
  // rebound DNS name cannot reach us, and (b) require any Origin header on a
  // state-changing request to match that Host. Non-browser clients (curl, the
  // test runner) send no Origin and are unaffected.
  const loopback = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
  const allowedHosts = new Set<string>([...loopback]);
  if (cfg.host) allowedHosts.add(cfg.host.toLowerCase());
  for (const h of cfg.allowedHosts ?? []) allowedHosts.add(h.toLowerCase());
  const hostname = (h?: string) => (h ?? '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
  const hostOk = (req: express.Request) => allowedHosts.has(hostname(req.headers.host));
  const extensionOrigins = new Set((cfg.extensionOrigins ?? DEFAULT_EXTENSION_ORIGINS).map((o) => o.toLowerCase().replace(/\/$/, '')));
  const originOk = (req: express.Request) => {
    const origin = req.headers.origin;
    if (!origin) return true; // same-origin navigations and non-browser clients send none
    // The recorder extension (an allow-listed id, never a web page) talks to the API from its own origin.
    if (req.path.startsWith('/api/') && extensionOrigins.has(origin.toLowerCase())) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };
  const stateChanging = (m: string) => m === 'POST' || m === 'PUT' || m === 'DELETE' || m === 'PATCH';

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // CSP and framing protection are for the studio's own pages. The bundled demo
    // site under /fixtures is a deliberate test target (inline scripts and all),
    // so it is left alone; real targets are loaded in the browser, not served here.
    if (!req.path.startsWith('/fixtures')) {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'");
    }
    if (!hostOk(req)) return res.status(403).json({ error: 'forbidden host' });
    if (stateChanging(req.method) && !originOk(req)) return res.status(403).json({ error: 'cross-origin request blocked' });
    next();
  });

  // --- rate limiting (before a caller is turned away, so token guessing is throttled too) ---------------
  if (limiter) {
    app.use('/api', (req, res, next) => {
      const p = auth.authenticate(req);
      if (p) (req as Authed).principal = p;
      const key = limitKey(req, p);
      let r = limiter.take('api', key);
      if (r.ok && isExpensive(req.method, req.originalUrl.split('?')[0])) r = limiter.take('expensive', key);
      if (r.ok) return next();
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
      res.status(429).json({ error: 'Too many requests; slow down and try again shortly' });
    });
  }

  // --- WebDriver grid (before the JSON parser: command bodies pass through as they are) ---
  let notifyGrid: (workspaceId: string, msg: object) => void = () => {};
  const gridStore = cfg.grid === false ? undefined : cfg.grid?.store ?? new FileGridStore(path.join(cfg.dataDir, 'grid'));
  const gridHub = cfg.grid === false || !gridStore ? undefined : new GridHub({
    store: gridStore, tenant: tenantId, network,
    options: { ...gridOptionsFromEnv(), relays: relaysFromEnv(), ...(cfg.grid ?? {}) },
    onChange: (s) => notifyGrid(s.workspaceId, { t: 'gridSession', session: s }),
  });
  const gridDeps = gridHub && gridStore ? { hub: gridHub, store: gridStore, tenant: tenantId, auth, access, features, limiter, limitKey } : undefined;
  if (gridDeps) mountGridWebDriver(app, gridDeps);
  const gateway = gridHub ? new PlaywrightGateway({ hub: gridHub, servers: new PlaywrightServers({ ...playwrightServersFromEnv(), ...(cfg.grid ? cfg.grid.playwrightServers ?? {} : {}) }), network }) : undefined;
  if (gridHub && gateway) gridHub.playwrightVersions = () => gateway.versions();

  // Responses from here on (API and the studio's own files) are sent compressed when the client accepts it.
  // The grid above is left alone: its clients are drivers, usually next to it.
  app.use(compression());

  // Request bodies: small by default; only file uploads (base64 in JSON) get a large allowance.
  const smallJson = express.json({ limit: '2mb' });
  const uploadJson = express.json({ limit: '15mb' });
  const bigBody = (p: string) => /^\/api\/sessions\/[^/]+\/filechooser$/.test(p) || /^\/api\/workspaces\/[^/]+\/planner\/docs$/.test(p) || /^\/api\/workspaces\/[^/]+\/recordings$/.test(p) || /^\/api\/workspaces\/[^/]+\/runs$/.test(p);
  app.use((req, res, next) => (bigBody(req.path) ? uploadJson : smallJson)(req, res, next));
  app.use((err: { status?: number; type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
    next(err);
  });
  const server = createServer(app);
  // maxPayload: the studio only sends small input events; refuse giant frames outright.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
    if (upgrade === 'websocket' && (req.url ?? '').split('?')[0] === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return;
    }
    if (upgrade === 'websocket' && (req.url ?? '').split('?')[0] === PLAYWRIGHT_PATH) {
      if (!hostOk(req as unknown as express.Request)) { socket.destroy(); return; }
      if (gridDeps && gateway) handlePlaywrightUpgrade({ ...gridDeps, gateway }, req, socket, head);
      else PlaywrightGateway.refuse(socket, 404, 'The grid is off on this server');
      return;
    }
    // Clients such as Java's HTTP client offer an HTTP/2 upgrade ("Upgrade: h2c") on
    // ordinary requests, e.g. Selenium's POST /session to the grid. Ignore the offer
    // and answer over HTTP/1.1 as usual.
    if (upgrade === 'h2c' && req.headers['sec-websocket-key'] === undefined) { answerOverHttp1(server, req, socket, head); return; }
    socket.destroy();
  });
  const clients = new Map<WebSocket, Principal>();

  /** Sends to every socket whose user can see the workspace (role checked per send, so removals take effect at once). */
  const broadcastTo = (workspaceId: string | undefined, msg: object) => {
    if (!workspaceId) return;
    const s = JSON.stringify(msg);
    for (const [c, p] of clients) if (c.readyState === c.OPEN && access.can(p, workspaceId, 'viewer')) c.send(s);
  };
  notifyGrid = (ws, msg) => broadcastTo(ws, msg);
  access.onActivity = (e) => {
    if (!e.workspaceId) return;
    const actor = store.getUser(e.actorId);
    broadcastTo(e.workspaceId, { t: 'activity', event: { ...e, actor: { id: e.actorId, name: actor?.name ?? e.actorId } } });
  };

  // --- authentication -----------------------------------------------------------------
  // Every /api route needs a signed-in caller except the sign-in endpoints themselves.
  const PUBLIC_API = new Set(['/api/auth/me', '/api/auth/login', '/api/auth/setup', '/api/auth/accept-invite', '/api/auth/logout']);
  const isPublic = (p: string) => PUBLIC_API.has(p) || (!!monitorService && AGENT_PATH.test(p)) || (ssoOn && (p === '/api/auth/sso/token' || /^\/api\/auth\/sso\/[^/]+\/(start|callback)$/.test(p)));
  app.use('/api', (req, res, next) => {
    const p = (req as Authed).principal ?? auth.authenticate(req);
    if (p) (req as Authed).principal = p;
    if (p || isPublic(req.originalUrl.split('?')[0])) return next();
    res.status(401).json({ error: 'unauthorized', authMode: auth.mode });
  });
  // While the data cannot be written (a full disk), refuse new changes instead of losing them later. Deleting
  // stays possible, it frees space, and so does signing in. The store keeps trying, and this ends by itself.
  app.use('/api', (req, res, next) => {
    if (!store.saveError || !stateChanging(req.method) || req.method === 'DELETE' || req.originalUrl.startsWith('/api/auth/')) return next();
    res.status(507).json({ error: 'The studio cannot save changes right now, so this was not done. Ask whoever runs it to check for free disk space; it keeps trying.' });
  });
  const who = (req: express.Request): Principal => {
    const p = (req as Authed).principal;
    if (!p) throw new HttpError(401, 'Sign in first');
    return p;
  };

  wss.on('connection', (ws, req) => {
    // Reject cross-site WebSocket connections (an attacker page cannot be allowed
    // to observe or drive recording sessions) and rebound Host names.
    if (!hostOk(req as unknown as express.Request)) { ws.close(4403, 'forbidden host'); return; }
    const origin = req.headers.origin;
    if (origin) { try { if (new URL(origin).host !== req.headers.host) { ws.close(4403, 'cross-origin'); return; } } catch { ws.close(4403, 'cross-origin'); return; } }
    const principal = auth.authenticate(req);
    const key = limitKey(req, principal);
    if (limiter && !limiter.take('api', key).ok) { ws.close(4429, 'rate limited'); return; }
    if (!principal) { ws.close(4401, 'unauthorized'); return; }
    const release = limiter?.openSocket(key);
    if (limiter && !release) { ws.close(4429, 'too many connections'); return; }
    ws.on('error', () => ws.terminate()); // e.g. a frame over maxPayload; never let it crash the server
    clients.set(ws, principal);
    ws.on('close', () => { clients.delete(ws); release?.(); });
    ws.on('message', (raw) => {
      if (limiter && !limiter.take('wsMessages', key).ok) return; // excess input events are dropped
      let msg: { t: string; sessionId: string; ev: InputEvent };
      try { msg = JSON.parse(String(raw)); } catch { return; }
      // A throw here would escape the socket and stop the whole server: check the shape first ("null", [], 1…).
      if (!msg || typeof msg !== 'object' || msg.t !== 'input' || typeof msg.sessionId !== 'string' || !msg.ev || typeof msg.ev !== 'object') return;
      // Driving a recording is editing the test: editors and owners only.
      const meta = sessionMeta.get(msg.sessionId);
      if (!meta || !access.can(principal, meta.workspaceId, 'editor')) return;
      sessions.get(msg.sessionId)?.input(msg.ev).catch(() => {});
    });
    // late joiners get the state of recordings they are allowed to see
    for (const s of sessions.values()) {
      if (!access.can(principal, sessionMeta.get(s.id)?.workspaceId, 'viewer')) continue;
      ws.send(JSON.stringify({ t: 'session', sessionId: s.id, mode: s.mode, live: s.live }));
      ws.send(JSON.stringify({ t: 'actions', sessionId: s.id, actions: s.actions }));
    }
  });

  const wrap = (fn: (req: express.Request, res: express.Response) => Promise<unknown> | unknown) =>
    async (req: express.Request, res: express.Response) => {
      try { const r = await fn(req, res); if (!res.headersSent) res.json(r ?? { ok: true }); }
      catch (e) { res.status(e instanceof HttpError ? e.status : e instanceof AiUnavailableError ? 503 : 400).json({ error: (e as Error).message }); }
    };
  /** A recording session the caller may drive (editor in its workspace). */
  const session = (req: express.Request, id: string, need: Role = 'editor') => {
    const s = sessions.get(id);
    const meta = sessionMeta.get(id);
    if (!s || !meta) throw notFound('recording session');
    access.require(who(req), meta.workspaceId, need, 'recording session');
    return s;
  };
  const test = (req: express.Request, id: string, need: Role) => access.test(who(req), id, need);
  /** Autosave sends many small updates; the activity trail keeps one "edited" entry per person per test per minute. */
  const logEdit = (p: Principal, t: TestCase, via: string) => {
    const last = store.listActivity({ workspaceId: t.projectId, testId: t.id, limit: 1 })[0];
    if (last && last.action === 'test.updated' && last.actorId === p.user.id && Date.now() - last.at < 60_000) return;
    access.log(p, { workspaceId: t.projectId, action: 'test.updated', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, via } });
  };
  const pushTest = (t: TestCase) => broadcastTo(t.projectId, { t: 'testUpdated', test: t });
  const rulesOr400 = (v: unknown) => { try { return checkNetworkRules(v); } catch (e) { if (e instanceof NetworkRuleError) throw new HttpError(400, e.message); throw e; } };
  app.get('/api/network/presets', wrap((req) => { who(req); return NETWORK_PRESETS; }));

  Object.assign(serverFeatures, {
    planner: { available: cfg.planner !== false },
    alerts: { available: !!alerts, setup: (ws) => (store.listIntegrations(ws).length ? undefined : 'Connect Slack, Teams, Jira or email under Alerts.') },
    logs: { available: !!logService },
    mcp: { available: !!mcpService },
    monitors: { available: !!monitorService },
    agents: { available: !!agentService },
    grid: { available: !!gridHub },
    scripts: { available: !!cfg.scripts },
    extension: { available: extensionOrigins.size > 0 },
    writer: { available: cfg.planner !== false },
    ai: { available: true, setup: (ws) => (aiFor(ws) ? undefined : 'Needs an AI provider and key: choose one on the AI model page.') },
    windows: { available: true, setup: () => (windowsApps.length ? undefined : 'To run here, the server needs WINDOWS_APPS and a Windows driver.') },
    webdriver: { available: true, setup: () => (allowedWebDriverUrls().length ? undefined : 'The server needs WEBDRIVER_ALLOWED_URLS.') },
    accounts: { available: auth.mode !== 'none' },
    sso: { available: ssoOn || auth.mode === 'proxy' },
  } satisfies ServerFeatures);
  features.adoptExisting((ws) => featuresInUse(store, ws, {
    grid: !!gridStore?.list(tenantId, { workspaceIds: [ws], limit: 1 }).length, jury: !!studioJury,
  }));
  mountFeatureRoutes(app, { store, access, features, wrap, who, broadcastTo });
  mountRecordingRoutes(app, { store, access, features, wrap, who, broadcastTo });
  if (gridDeps) mountGridApi(app, { ...gridDeps, wrap, who });
  mountTeamRoutes(app, { store, access, auth, wrap, who, broadcastTo, setupToken: cfg.setupToken, ssoProviders: ssoOn ? sso!.list() : [] });
  if (ssoOn) mountSsoRoutes(app, { sso: sso!, auth, access, extensionOrigins });
  const envMinutes = Number(process.env.HEAL_MINUTES_SAVED);
  mountInsightsRoutes(app, {
    store, access, wrap, who, broadcastTo, tenant: cfg.tenant ?? 'default',
    minutesPerHeal: cfg.minutesPerHeal ?? (Number.isFinite(envMinutes) && envMinutes >= 0 ? envMinutes : DEFAULT_MINUTES_PER_HEAL),
    prepareRuns: logService ? (ws, newRuns) => logService.reapply(ws, newRuns) : undefined,
    onRuns: (ws, newRuns, batch) => {
      try { logService?.observe(ws, newRuns); } catch { /* best-effort */ }
      alerts?.onRuns(ws, newRuns, batch);
    },
  });
  mountEnvironmentRoutes(app, { store, access, wrap, who, keys: secretKeys, tenant: cfg.tenant ?? 'default', broadcastTo });
  mountExceptionRoutes(app, { store, access, wrap, who, broadcastTo });
  mountCodeProjectRoutes(app, { store, access, wrap, who, uploadsDir });
  mountDataSetRoutes(app, { store, access, wrap, who, broadcastTo, pushTest: (t) => pushTest(t) });
  mountFlowRoutes(app, { store, access, wrap, who, broadcastTo, pushTest: (t) => pushTest(t), sessions: flowSessions });
  mountBugRoutes(app, { store, access, features, wrap, who, keys: secretKeys, tenant: cfg.tenant ?? 'default', http: outbound, publicUrl: ic?.publicUrl,
    finishedRun: (id) => { const e = runs.get(id)?.execution; return e && e.status !== 'running' && e.status !== 'queued' ? e : undefined; },
    learn: logService ? (ws, findings, step, key, url, by) => logService.learnFromIssue(ws, findings, step, key, url, by, 'bug-report') : undefined });
  let scripts: ScriptService | undefined;
  let listenPort = 0;
  if (cfg.scripts) {
    const sc = cfg.scripts;
    const executor: ScriptExecutor = typeof sc.executor === 'object' ? sc.executor : sc.executor === 'docker' ? new DockerExecutor(sc.docker) : new LocalProcessExecutor();
    const sources = sc.sources ?? new FileSuiteSourceStore(path.join(cfg.dataDir, 'suites'));
    scripts = new ScriptService({
      allowed: (ws) => features.on(ws, 'scripts'),
      store, tenant: tenantId, keys: secretKeys, executor, sources, runsDir: path.join(cfg.dataDir, 'script-runs'), alerts, publicUrl: ic?.publicUrl,
      maxRunning: sc.maxRunning, tickMs: sc.tickMs, passEnv: sc.passEnv, git: { allowedHosts: sc.gitAllowedHosts }, maxTimeoutMinutes: sc.maxTimeoutMinutes,
      broadcast: (ws, msg) => broadcastTo(ws, msg),
      gridUrl: () => (!gridHub ? undefined : sc.gridUrl ?? (executor.id === 'local' || sc.docker?.network === 'host' ? `http://127.0.0.1:${listenPort}/wd/hub` : undefined)),
      gridCredential: (userId, ttl, workspaceId) => {
        if (auth.mode === 'none') return cfg.token ? { token: cfg.token, revoke: () => {} } : undefined;
        // Grid-only and bound to the suite's workspace: the suite's code (a repository anyone may push to)
        // gets a way to open browsers, not the API access of the person who started or scheduled the run.
        const t = issueToken(store, userId, 'api', 'Script suite run (temporary, grid only)', ttl, { kind: 'grid', workspaceId });
        return { token: t.secret, revoke: () => { store.deleteToken(t.id); } };
      },
    });
    mountScriptRoutes(app, { store, access, wrap, who, scripts, sources, alerts, tenant: tenantId, git: { allowedHosts: sc.gitAllowedHosts }, maxUploadBytes: sc.maxUploadBytes, maxTimeoutMinutes: sc.maxTimeoutMinutes });
  }
  if (agentService && agentHttp) mountAgentRoutes(app, { store, access, wrap, who, service: agentService, http: agentHttp, keys: secretKeys, tenant: tenantId, judgeName: (ws) => judgeFor(ws).name });
  mountReadinessRoutes(app, { store, access, wrap, who });
  const reports = mountReportRoutes(app, {
    store, access, features, wrap, who, alerts, publicUrl: ic?.publicUrl, limiter, limitKey, tickMs: cfg.reports?.tickMs,
    minutesPerHeal: cfg.minutesPerHeal ?? (Number.isFinite(envMinutes) && envMinutes >= 0 ? envMinutes : DEFAULT_MINUTES_PER_HEAL),
  });
  if (monitorService) mountMonitorRoutes(app, { store, access, wrap, who, monitors: monitorService, alerts, pollMs: monitorCfg ? monitorCfg.pollMs : undefined });
  const siteChecks = mountSiteCheckRoutes(app, { store, access, network, artifactsDir, wrap, who, broadcastTo, alerts, publicUrl: ic?.publicUrl, allowed: (ws) => features.on(ws, 'sitecheck'), ...cfg.siteChecks });
  mountDefectRoutes(app, { store, access, features, wrap, who, keys: secretKeys, tenant: cfg.tenant ?? 'default', http: outbound, publicUrl: ic?.publicUrl, aiFor, artifactsDir,
    finishedRun: (id) => { const e = runs.get(id)?.execution; return e && e.status !== 'running' && e.status !== 'queued' ? e : undefined; } });
  if (mcpService) mountMcpRoutes(app, { store, access, wrap, who, mcp: mcpService, policy: mcpPolicy, aiFor, broadcastTo, needPlanner: (ws) => features.require(ws, 'planner') });
  if (logService) mountLogRoutes(app, { store, access, wrap, who, logs: logService, http: logHttp!, keys: secretKeys, tenant: cfg.tenant ?? 'default', broadcastTo });
  if (alerts && outbound) mountIntegrationRoutes(app, { store, access, wrap, who, alerts, http: outbound, keys: secretKeys, tenant: cfg.tenant ?? 'default' });
  let writer: ReturnType<typeof mountWriterRoutes> | undefined;
  if (cfg.planner !== false) {
    const pc = cfg.planner ?? {};
    const plannerHttp = pc.confluence === false ? undefined : createHttpClient({ allowedHosts: pc.allowedHosts ?? ic?.allowedHosts, timeoutMs: 20_000 });
    mountPlannerRoutes(app, { store, access, wrap, who, aiFor, http: plannerHttp, broadcastTo });
    writer = mountWriterRoutes(app, {
      store, access, wrap, who, aiFor, broadcastTo, keys: secretKeys, tenant: cfg.tenant ?? 'default', artifactsDir, uploadsDir: path.join(uploadsDir, 'tmp'), network,
      // Not a run of a saved test: no healing, no retries, and nothing in the run history.
      replay: async (t, env, slow, signal) => {
        const vault = new SecretVault();
        for (const [k, v] of Object.entries(env?.secrets ?? {})) vault.set(k, v);
        const engine = createEngine(t, { stepRetries: 0, aiHealing: 'off', variables: env?.variables ?? {} }, { artifactsDir, vault, fileRoots: [uploadsDir], network, ...(slow ? { probe: new SlowServer() } : {}) });
        const stop = () => engine.stop();
        signal.addEventListener('abort', stop, { once: true });
        const timer = setTimeout(stop, cfg.executionTimeoutMs ?? 5 * 60_000);
        try {
          const e = await engine.run();
          return { passed: e.status === 'passed', error: e.steps.find((x) => x.status === 'failed')?.error ?? `the replay was ${e.status}` };
        } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
      },
    });
  }

  // --- recording sessions -------------------------------------------------------
  app.post('/api/sessions', wrap(async (req) => {
    const p = who(req);
    if (sessions.size >= maxRecordings) throw new HttpError(429, `All ${maxRecordings} recording slots of this studio are in use. Try again when a recording is finished, or raise MAX_RECORDINGS.`);
    const { url, testId, viewport, live, workspaceId } = req.body as { url?: string; testId?: string; viewport?: { width: number; height: number }; live?: boolean; workspaceId?: string };
    const asked = sanitizeTargetFields(req.body as Record<string, unknown>);
    if (live && !liveBrowserAvailable()) throw new Error('Live browser needs a display. Run the studio on your desktop, or start it with "xvfb-run npm start" on a server.');
    // Check access before a browser is started.
    const existing = testId ? test(req, testId, 'editor') : undefined;
    const wsId = existing?.projectId ?? (workspaceId ? (access.require(p, workspaceId, 'editor'), workspaceId) : access.defaultWorkspaceFor(p));
    // Where to record: what the request asks for, else the test's own settings.
    const target: Pick<TestCase, 'platform' | 'app' | 'device'> = {
      platform: 'platform' in asked ? asked.platform : existing?.platform,
      app: 'app' in asked ? asked.app : existing?.app,
      device: 'device' in asked ? asked.device : existing?.device,
    };
    const native = isNativeMobile(target);
    // A test that already runs on a phone or app can still be re-recorded there; new ones need the feature.
    if (native && target.platform !== existing?.platform) features.require(wsId, 'native');
    if (!native && target.device && target.device.name !== existing?.device?.name) features.require(wsId, 'phones');
    if (native && live) throw new Error('Live window is for web pages; native apps show the device screen');
    if (target.platform && target.platform !== 'web' && !native) throw new Error(`Recording ${target.platform} apps is not available on this studio`);
    const s = native
      ? new NativeRecorderSession({ artifactsDir, platform: target.platform as 'android' | 'ios', app: target.app })
      : new RecorderSession({ artifactsDir, uploadsDir: path.join(uploadsDir, 'tmp'), viewport: viewport === undefined ? undefined : clampViewport(viewport), live: !!live, device: target.device, network });
    sessions.set(s.id, s);
    sessionMeta.set(s.id, { workspaceId: wsId, userId: p.user.id, target: native ? { platform: target.platform, app: target.app } : { ...(target.platform ? { platform: target.platform } : {}), device: target.device } });
    if (existing) { s.testId = existing.id; s.actions = JSON.parse(JSON.stringify(existing.actions)); s.vault.mergeFrom(vaultFor(existing)); }
    const send = (msg: object) => broadcastTo(wsId, msg);
    s.on('frame', (f) => send({ t: 'frame', sessionId: s.id, ...f }));
    s.on('actions', (actions) => send({ t: 'actions', sessionId: s.id, actions }));
    s.on('url', (u) => send({ t: 'url', sessionId: s.id, url: u }));
    s.on('tabs', (tabs) => send({ t: 'tabs', sessionId: s.id, ...tabs }));
    s.on('pick', (pk) => send({ t: 'pick', sessionId: s.id, ...pk }));
    s.on('fileChooser', (fc) => send({ t: 'fileChooser', sessionId: s.id, ...fc }));
    s.on('selectOpen', (so) => send({ t: 'selectOpen', sessionId: s.id, ...so }));
    s.on('log', (l) => send({ t: 'log', sessionId: s.id, ...l }));
    s.on('mode', (m) => send({ t: 'mode', sessionId: s.id, mode: m }));
    s.on('windowClosed', () => send({ t: 'windowClosed', sessionId: s.id }));
    s.on('closed', () => { sessions.delete(s.id); sessionMeta.delete(s.id); send({ t: 'sessionClosed', sessionId: s.id }); });
    try {
      await s.start();
    } catch (e) {
      await s.stop();
      throw e;
    }
    await s.startScreencast();
    // A native session ignores the studio's web URL; a deep link (myapp://…) is opened in the app.
    if (url && (!native || !/^https?:/i.test(url))) await s.navigate(url);
    access.log(p, { workspaceId: wsId, action: 'recording.started', targetType: 'test', targetId: existing?.id, testId: existing?.id, details: { live: !!live, ...(native ? { platform: target.platform! } : target.device ? { device: target.device.name } : {}) } });
    return { id: s.id, viewport: s.viewport, live: s.live, workspaceId: wsId, platform: target.platform ?? 'web', device: native ? null : target.device ?? null };
  }));
  app.post('/api/sessions/:id/navigate', wrap((req) => session(req, req.params.id).navigate(String(req.body.url))));
  app.post('/api/sessions/:id/history', wrap((req) => session(req, req.params.id).history(req.body.kind)));
  app.post('/api/sessions/:id/mode', wrap((req) => session(req, req.params.id).setMode(req.body.mode as RecorderMode)));
  app.post('/api/sessions/:id/tab', wrap((req) => session(req, req.params.id).switchTab(String(req.body.alias))));
  app.put('/api/sessions/:id/actions', wrap((req) => { const s = session(req, req.params.id); s.actions = normalizeActions(req.body?.actions); s.emit('actions', s.actions); }));
  app.post('/api/sessions/:id/actions', wrap((req) => {
    const s = session(req, req.params.id);
    const a = normalizeAction(req.body?.action, 'The step');
    const index = req.body?.index;
    s.addAction(a, Number.isInteger(index) ? index : undefined);
    return a;
  }));
  /** Things on the current page that would tell a person "it worked", best first. */
  app.get('/api/sessions/:id/check-ideas', wrap(async (req) => {
    const s = session(req, req.params.id);
    if (!(s instanceof RecorderSession)) return { ideas: [] };
    await s.settled();
    return { ideas: await s.checkIdeas() };
  }));
  app.post('/api/sessions/:id/select', wrap((req) => session(req, req.params.id).chooseOption(req.body.target, req.body.values, req.body.pageAlias)));
  app.post('/api/sessions/:id/filechooser', wrap(async (req) => {
    const s = session(req, req.params.id);
    const dir = path.join(uploadsDir, s.id);
    mkdirSync(dir, { recursive: true });
    const list = req.body?.files;
    if (!Array.isArray(list) || list.some((f) => !f || typeof f !== 'object' || typeof f.dataBase64 !== 'string')) throw new HttpError(400, 'files must be a list of { name, dataBase64 }');
    const files = (list as { name: unknown; dataBase64: string }[]).map((f) => {
      const name = path.basename(String(f.name ?? '')).replace(/[^\w.\- ]/g, '_').slice(0, 100) || 'upload.bin';
      const p = path.join(dir, name);
      writeFileSync(p, Buffer.from(f.dataBase64, 'base64'));
      return { name, path: p };
    });
    await s.resolveFileChooser(String(req.body.id), files);
  }));
  app.post('/api/sessions/:id/save', wrap((req) => {
    const p = who(req);
    const s = session(req, req.params.id);
    const { name: rawName, testId, rememberPasswords } = (req.body ?? {}) as { name?: unknown; testId?: unknown; rememberPasswords?: unknown };
    const existing = typeof testId === 'string' && testId ? test(req, testId, 'editor') : undefined;
    // The recording's remembered passwords go into the saved test's vault: never into another workspace's test.
    if (existing && existing.projectId !== sessionMeta.get(s.id)!.workspaceId) throw new HttpError(400, 'That test is in another workspace; record it from its own workspace');
    const name = rawName === undefined || rawName === null || rawName === '' ? undefined : normalizeName(rawName, 'Recorded flow');
    const now = Date.now();
    // The test now runs where it was recorded (device, native app).
    const where = sessionMeta.get(s.id)!.target;
    const t: TestCase = existing
      ? { ...existing, ...where, viewport: s.viewport, actions: s.actions, name: name ?? existing.name, updatedBy: p.user.id }
      : { id: newId('test'), name: name || 'Recorded flow', projectId: sessionMeta.get(s.id)!.workspaceId, createdAt: now, updatedAt: now, viewport: s.viewport, variables: {}, actions: s.actions, startUrl: s.actions.find((a) => a.type === 'navigate')?.metadata.url, ...where, createdBy: p.user.id, updatedBy: p.user.id };
    if (!t.device) delete t.device;
    if (!t.app) delete t.app;
    if (!t.platform) delete t.platform;
    store.saveTest(t);
    if (existing) logEdit(p, t, 'recording');
    else access.log(p, { workspaceId: t.projectId, action: 'test.created', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, via: 'recording' } });
    s.testId = t.id;
    const v = vaults.get(t.id) ?? new SecretVault();
    v.mergeFrom(s.vault);
    vaults.set(t.id, v);
    // Only when asked, or when this test already has a remembered password and a new one was typed.
    if (features.on(t.projectId, 'remember') && (rememberPasswords === true || (rememberPasswords === undefined && store.getRemembered(t.id)))) {
      const r = rememberSecrets(secretKeys, tenantId, t, s.vault, p.user.id);
      if (r) {
        store.saveRemembered(r);
        access.log(p, { workspaceId: t.projectId, action: 'test.password_remembered', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name } });
      }
    } else if (rememberPasswords === false) store.deleteRemembered(t.id);
    return t;
  }));
  app.post('/api/sessions/:id/stop', wrap(async (req) => { await session(req, req.params.id).stop(); }));

  // --- tests --------------------------------------------------------------------------
  // Lists the tests in every workspace the caller can see (CI's ServerSource relies on this), or one workspace.
  // All of them unless ?limit= asks for pages (X-Next-Cursor then holds the `cursor` of the next one); ?view=list leaves out steps and data.
  app.get('/api/tests', wrap((req, res) => {
    const p = who(req);
    const only = req.query.workspaceId ? String(req.query.workspaceId) : undefined;
    const view = req.query.view === undefined || req.query.view === 'full' ? undefined : req.query.view;
    if (view !== undefined && view !== 'list') throw new HttpError(400, 'view must be list or full');
    if (only) access.require(p, only, 'viewer');
    let tests = only ? store.listTests(only) : store.listTests().filter((t) => access.can(p, t.projectId, 'viewer'));
    const after = cursorParam(req.query.cursor);
    if (req.query.limit !== undefined || after) {
      const key = (t: TestCase) => ({ at: t.updatedAt, id: t.id });
      const { items, next } = pageOf([...tests].sort((a, b) => newestFirst(key(a), key(b))), key, intParam(req.query.limit, 1, 1000, 100), after);
      if (next) res.setHeader(NEXT_CURSOR, encodeURIComponent(next));
      tests = items;
    }
    return view ? tests.map(testListItem) : tests;
  }));
  app.get('/api/tests/:id', wrap((req) => test(req, req.params.id, 'viewer')));
  app.post('/api/tests', wrap((req) => {
    // create or import (accepts an exported JSON test)
    const p = who(req);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpError(400, 'Send the test as a JSON object');
    const body = req.body as Partial<TestCase> & { workspaceId?: string };
    const actions = normalizeActions(body.actions);
    if (body.workspaceId !== undefined && typeof body.workspaceId !== 'string') throw new HttpError(400, 'workspaceId must be text');
    if (body.projectId !== undefined && typeof body.projectId !== 'string') delete body.projectId;
    // An explicit workspaceId must be writable. An imported file's projectId is honoured only when it
    // names a workspace here that the caller can write to; otherwise the test lands in their default.
    const wsId = body.workspaceId ? (access.require(p, body.workspaceId, 'editor'), body.workspaceId)
      : body.projectId && access.can(p, body.projectId, 'editor') ? body.projectId
      : access.defaultWorkspaceFor(p);
    const now = Date.now();
    const t = store.saveTest({
      id: newId('test'), name: normalizeName(body.name, 'Imported test'), projectId: wsId, createdAt: now, updatedAt: now,
      viewport: clampViewport(body.viewport), variables: normalizeVariables(body.variables), actions, startUrl: typeof body.startUrl === 'string' ? body.startUrl : undefined,
      ...definedOnly(sanitizeTargetFields(body as Record<string, unknown>)),
      ...(Array.isArray(body.dataRows) && body.dataRows.length ? { dataRows: normalizeRows(body.dataRows) } : {}),
      ...(body.kind === 'flow' ? { kind: 'flow' as const, reuseSession: !!body.reuseSession } : {}),
      ...(body.network !== undefined && body.network !== null && rulesOr400(body.network).length ? { network: rulesOr400(body.network) } : {}),
      ...(body.exceptions !== undefined && body.exceptions !== null && exceptionRulesOr400(body.exceptions, 'Test exception rules').length ? { exceptions: exceptionRulesOr400(body.exceptions, 'Test exception rules') } : {}),
      createdBy: p.user.id, updatedBy: p.user.id,
    });
    access.log(p, { workspaceId: wsId, action: 'test.created', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name } });
    return t;
  }));
  app.put('/api/tests/:id', wrap((req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpError(400, 'Send the changes as a JSON object');
    // Quarantine has its own endpoints (stamped and logged), so an editor saving a stale copy never flips it.
    const { id: _id, projectId: _ws, createdAt: _c, createdBy: _cb, updatedAt: _u, quarantine: _q, dataSetId: _ds, baseUpdatedAt, ...body } = req.body as Partial<TestCase> & { baseUpdatedAt?: number };
    if (body.actions === null) throw new HttpError(400, 'actions must be a list of steps');
    if (body.actions !== undefined) body.actions = normalizeActions(body.actions);
    if (body.name !== undefined) body.name = normalizeName(body.name, t.name);
    if (body.variables !== undefined) body.variables = normalizeVariables(body.variables);
    if (body.startUrl !== undefined && body.startUrl !== null && typeof body.startUrl !== 'string') throw new HttpError(400, 'startUrl must be text');
    if (body.dataRows !== undefined && body.dataRows !== null && !Array.isArray(body.dataRows)) throw new HttpError(400, 'dataRows must be a list');
    // Optional optimistic locking: a client that sends the version it edited gets 409 instead of overwriting a teammate's change.
    if (baseUpdatedAt !== undefined && baseUpdatedAt !== t.updatedAt) throw new HttpError(409, 'Someone else changed this test after you opened it. Reload it and try again.');
    if (body.viewport !== undefined) body.viewport = clampViewport(body.viewport, t.viewport);
    if (body.dataRows !== undefined) body.dataRows = body.dataRows === null || !body.dataRows.length ? undefined : normalizeRows(body.dataRows);
    // Rows typed into the test itself: it no longer follows the table on the Test data page.
    const ownRows = 'dataRows' in body && JSON.stringify(body.dataRows ?? []) !== JSON.stringify(t.dataRows ?? []);
    if (body.network !== undefined) body.network = rulesOr400(body.network);
    if (body.exceptions !== undefined) { const r = body.exceptions === null ? [] : exceptionRulesOr400(body.exceptions, 'Test exception rules'); body.exceptions = r.length ? r : undefined; }
    const where = sanitizeTargetFields(body as Record<string, unknown>);
    const saved = store.saveTest(definedOnly({ ...t, ...body, ...where, ...(ownRows ? { dataSetId: undefined } : {}), id: t.id, projectId: t.projectId, createdAt: t.createdAt, updatedBy: p.user.id }) as TestCase);
    if (body.name !== undefined && body.name !== t.name) access.log(p, { workspaceId: t.projectId, action: 'test.renamed', targetType: 'test', targetId: t.id, testId: t.id, details: { from: t.name, to: saved.name } });
    else logEdit(p, saved, 'editor');
    return saved;
  }));
  // Quarantine: a known-flaky test keeps running and reporting, but its failures stop failing CI builds and sending alerts.
  app.post('/api/tests/:id/quarantine', wrap((req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    const reason = (req.body as { reason?: unknown }).reason;
    if (reason !== undefined && typeof reason !== 'string') throw new Error('reason must be text');
    const quarantine = sanitizeQuarantine({ reason, by: p.user.id, at: Date.now() })!;
    const saved = store.saveTest({ ...t, quarantine, updatedBy: p.user.id });
    access.log(p, { workspaceId: t.projectId, action: 'test.quarantined', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, ...(quarantine.reason ? { reason: quarantine.reason } : {}) } });
    pushTest(saved);
    return saved;
  }));
  app.delete('/api/tests/:id/quarantine', wrap((req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    if (!t.quarantine) return t;
    const { quarantine: _q, ...rest } = t;
    const saved = store.saveTest({ ...rest, updatedBy: p.user.id });
    access.log(p, { workspaceId: t.projectId, action: 'test.released', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name } });
    pushTest(saved);
    return saved;
  }));
  // Test doctor: static checks with one-click fixes.
  app.get('/api/tests/:id/lint', wrap((req) => {
    const t = test(req, req.params.id, 'viewer');
    const findings = lintTest(t);
    return { testId: t.id, score: healthScore(findings), findings };
  }));
  app.post('/api/tests/:id/lint/fix', wrap((req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    const ids = (req.body as { ids?: unknown }).ids;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string'))) throw new Error('ids must be a list of finding ids');
    const r = applyFixes(t, ids as string[] | undefined);
    if (!r.applied.length) return { applied: [], test: t, score: healthScore(lintTest(t)), findings: lintTest(t) };
    // Passwords leave the saved test and go to the test's in-memory vault, like recorded passwords.
    if (Object.keys(r.secrets).length) {
      const v = vaults.get(t.id) ?? new SecretVault();
      for (const [k, val] of Object.entries(r.secrets)) v.set(k, val);
      vaults.set(t.id, v);
    }
    const saved = store.saveTest({ ...r.test, id: t.id, projectId: t.projectId, createdAt: t.createdAt, updatedBy: p.user.id });
    access.log(p, { workspaceId: t.projectId, action: 'test.updated', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, via: 'doctor', fixes: r.applied.length } });
    pushTest(saved);
    const findings = lintTest(saved);
    return { applied: r.applied, secrets: Object.keys(r.secrets), variables: Object.keys(r.variables), test: saved, score: healthScore(findings), findings };
  }));
  app.get('/api/lint', wrap((req) => {
    const p = who(req);
    const ws = req.query.workspaceId ? String(req.query.workspaceId) : access.defaultWorkspaceFor(p);
    access.require(p, ws, 'viewer');
    features.require(ws, 'doctor');
    const tests = store.listTests(ws);
    const per = tests.map((t) => { const f = lintTest(t); return { testId: t.id, name: t.name, score: healthScore(f), errors: f.filter((x) => x.severity === 'error').length, warnings: f.filter((x) => x.severity === 'warning').length, info: f.filter((x) => x.severity === 'info').length }; });
    return { workspaceId: ws, score: per.length ? Math.round(per.reduce((n, x) => n + x.score, 0) / per.length) : 100, tests: per.sort((a, b) => a.score - b.score), suite: lintSuite(tests) };
  }));
  app.delete('/api/tests/:id', wrap((req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    if (t.kind === 'flow') {
      const users = flowUsers(store.listTests(t.projectId), t.id);
      if (users.length) throw new HttpError(409, `These shared steps are used by ${users.length} test(s): ${users.slice(0, 5).map((u) => u.name).join(', ')}${users.length > 5 ? '…' : ''}. Remove them from those tests first.`);
    }
    const deleted = store.deleteTest(t.id);
    vaults.delete(t.id);
    void snapshots.deleteTest(tenantId, t.id).catch(() => {});
    access.log(p, { workspaceId: t.projectId, action: 'test.deleted', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name } });
    return { deleted };
  }));
  /** Which passwords the test types, and whether they are remembered. Never the values. */
  app.get('/api/tests/:id/passwords', wrap((req) => {
    const t = test(req, req.params.id, 'viewer');
    const r = store.getRemembered(t.id);
    return { needed: secretsTyped(withFlows(t)), remembered: r ? { names: r.names, origins: r.origins, savedAt: r.savedAt } : null };
  }));
  app.delete('/api/tests/:id/passwords', wrap((req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    const deleted = store.deleteRemembered(t.id);
    vaults.delete(t.id);
    if (deleted) access.log(p, { workspaceId: t.projectId, action: 'test.password_forgotten', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name } });
    return { deleted };
  }));
  app.post('/api/tests/:id/clone', wrap(async (req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    const c = store.cloneTest(t.id);
    if (!c) throw notFound('test');
    c.createdBy = p.user.id; c.updatedBy = p.user.id; store.saveTest(c);
    const v = vaults.get(t.id);
    if (v) vaults.set(c.id, v);
    await snapshots.copyTest(tenantId, t.id, c.id);
    access.log(p, { workspaceId: t.projectId, action: 'test.cloned', targetType: 'test', targetId: c.id, testId: c.id, details: { from: t.name, name: c.name } });
    return c;
  }));
  /**
   * Share a test with another workspace: "copy" leaves the original where it is,
   * "move" transfers it (with its comments and run history). Needs editor in both.
   * Recorded secrets (masked passwords) move with a test but are never copied
   * into another workspace, whose members could otherwise replay them anywhere.
   */
  // The other workspace gets the rows, not the link to a table it does not have.
  const withoutDataSet = ({ dataSetId: _d, ...rest }: TestCase): TestCase => rest;
  app.post('/api/tests/:id/share', wrap(async (req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    const { workspaceId, mode = 'copy' } = req.body as { workspaceId?: string; mode?: 'copy' | 'move' };
    if (!workspaceId) throw new Error('Choose a workspace to share with');
    if (mode !== 'copy' && mode !== 'move') throw new Error('mode must be copy or move');
    access.require(p, workspaceId, 'editor');
    if (workspaceId === t.projectId) throw new Error('The test is already in that workspace');
    const from = store.getWorkspace(t.projectId)!;
    const to = store.getWorkspace(workspaceId)!;
    if (mode === 'move') {
      for (const c of store.listComments(t.id)) store.saveComment({ ...c, workspaceId });
      store.moveRuns(t.id, t.projectId, workspaceId);
      // The people of the other workspace did not type it: they record it again if they need it.
      store.deleteRemembered(t.id);
      const moved = store.saveTest({ ...withoutDataSet(t), projectId: workspaceId, updatedBy: p.user.id });
      const details = { name: t.name, from: from.name, to: to.name };
      access.log(p, { workspaceId: from.id, action: 'test.moved_out', targetType: 'test', targetId: t.id, testId: t.id, details });
      access.log(p, { workspaceId, action: 'test.moved_in', targetType: 'test', targetId: t.id, testId: t.id, details });
      broadcastTo(from.id, { t: 'testRemoved', testId: t.id });
      pushTest(moved);
      return moved;
    }
    const now = Date.now();
    const copy = store.saveTest({ ...structuredClone(withoutDataSet(t)), id: newId('test'), projectId: workspaceId, createdAt: now, createdBy: p.user.id, updatedBy: p.user.id });
    await snapshots.copyTest(tenantId, t.id, copy.id);
    access.log(p, { workspaceId: from.id, action: 'test.shared', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, to: to.name } });
    access.log(p, { workspaceId, action: 'test.created', targetType: 'test', targetId: copy.id, testId: copy.id, details: { name: copy.name, via: `shared from ${from.name}` } });
    return copy;
  }));
  app.get('/api/tests/:id/export', (req, res) => {
    const t = store.getTest(req.params.id);
    const p = (req as Authed).principal;
    if (!t || !p || !access.can(p, t.projectId, 'viewer')) return res.status(404).end();
    const slug = t.name.replace(/[^\w]+/g, '-').toLowerCase();
    // Exports carry the shared steps they use, so they run on their own (CI, another studio).
    let full = t;
    try { full = resolveFlows(t, (id) => { const f = store.getTest(id); return f && f.projectId === t.projectId ? f : undefined; }); } catch { /* export as saved */ }
    if (req.query.format === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="${slug}.json"`);
      return res.json(full);
    }
    const native = isNativeMobile(t);
    // Web tests can be exported to other frameworks and languages (?format=selenium-java, cypress…).
    const format = typeof req.query.format === 'string' && req.query.format !== 'code' ? req.query.format : undefined;
    if (format && !native && t.platform !== 'windows') {
      if (format !== 'playwright-ts' && !features.on(t.projectId, 'export')) return res.status(403).json({ error: 'Export to other frameworks is turned off in this workspace. An owner can turn it on under Features.' });
      let out: ReturnType<typeof exportTest>;
      try { out = exportTest(full, format); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
      res.setHeader('Content-Disposition', `attachment; filename="${out.fileName.replace(/["\\\r\n]/g, '')}"`);
      return res.type('text/plain').send(out.code);
    }
    res.setHeader('Content-Disposition', `attachment; filename="${slug}${native ? '.appium' : '.spec'}.ts"`);
    res.type('text/plain').send(native ? generateAppiumTest(full) : t.platform === 'windows' ? generateDesktopTest(full) : generatePlaywrightTest(full));
  });
  /** Frameworks and languages a web test can be exported to. */
  app.get('/api/export-formats', wrap((req) => {
    who(req);
    return EXPORT_TARGETS.map((t) => ({ id: t.id, label: t.label, framework: t.framework, language: t.language, editorLanguage: t.editorLanguage, version: t.defaultVersion }));
  }));
  app.post('/api/codegen', wrap((req) => {
    const p = who(req);
    const raw = req.body?.test;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Send the test to generate code for as "test"');
    // A draft from the editor may hold half-made steps: leave those out of the code instead of failing.
    const draftSteps = Array.isArray((raw as TestCase).actions) ? (raw as TestCase).actions : [];
    const skipped: string[] = [];
    const steps = draftSteps.flatMap((a, i) => { try { return [normalizeAction(a, `Step ${i + 1}`)]; } catch (e) { skipped.push((e as Error).message); return []; } });
    const body = { ...(raw as TestCase), name: typeof (raw as TestCase).name === 'string' ? (raw as TestCase).name : 'Recorded flow', variables: normalizeVariables((raw as TestCase).variables && typeof (raw as TestCase).variables === 'object' ? (raw as TestCase).variables : {}), actions: steps };
    // Fill in shared steps from the caller's workspace, so the Code tab shows what will run.
    const ws = typeof body?.projectId === 'string' && access.can(p, body.projectId, 'viewer') ? body.projectId : undefined;
    let full = body;
    if (ws && Array.isArray(body.actions) && body.actions.some((a) => a?.type === 'useFlow')) {
      try { full = resolveFlows({ ...body, id: body.id ?? 'draft' }, (id) => { const f = store.getTest(id); return f && f.projectId === ws ? f : undefined; }); } catch { /* show as saved */ }
    }
    if (isNativeMobile(full ?? {})) return { code: generateAppiumTest(full), language: 'appium' };
    if (full?.platform === 'windows') return { code: generateDesktopTest(full, req.body.options), language: 'webdriverio' };
    const format = typeof req.body.format === 'string' ? req.body.format : 'playwright-ts';
    if (format !== 'playwright-ts') {
      const out = exportTest(full, format, req.body.options);
      return { code: out.code, language: out.target.id, editorLanguage: out.target.editorLanguage, fileName: out.fileName, warnings: [...skipped, ...out.warnings] };
    }
    return { code: generatePlaywrightTest(full, req.body.options), language: 'playwright', editorLanguage: 'typescript', warnings: skipped };
  }));
  // Mobile: device profiles for web emulation, and the app driver servers native tests may use.
  app.get('/api/devices', wrap(() => ({ devices: listDevices(), appium: { servers: appiumServersForDisplay() }, webdriver: { servers: webDriverServersForDisplay() } })));

  // --- executions ---------------------------------------------------------------------
  app.post('/api/tests/:id/run', wrap(async (req) => {
    // More runs than slots wait in the queue (they show as "queued"); only a full queue refuses.
    if (runQueue.length >= maxQueued) throw new HttpError(429, `The run queue is full (${maxQueued} waiting, ${maxRunning} running); try again shortly`);
    if (runQueue.filter((q) => q.workspaceId === (req.params.id && store.getTest(req.params.id)?.projectId)).length >= maxQueuedPerWorkspace) throw new HttpError(429, `This workspace already has ${maxQueuedPerWorkspace} runs waiting; try again shortly`);
    if ((req.body as { options?: ExecutionOptions }).options?.headless === false && !liveBrowserAvailable()) {
      throw new Error('Live browser needs a display. Run the studio on your desktop, or start it with "xvfb-run npm start" on a server.');
    }
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    const { options = {}, liveSessionId } = req.body as { options?: ExecutionOptions; liveSessionId?: string };
    if (options.seed !== undefined && (typeof options.seed !== 'string' || !/^[\w./#-]{0,128}$/.test(options.seed))) throw new Error('seed must be letters, digits, _ . / # or -');
    if (options.dataRow !== undefined && (!Number.isInteger(options.dataRow) || options.dataRow < 0)) throw new Error('dataRow must be a row number from 0');
    if (options.network !== undefined) options.network = rulesOr400(options.network);
    if (options.exceptions !== undefined) options.exceptions = resolveRecoveryFlows(exceptionRulesOr400(options.exceptions, 'Run exception rules'), workspaceFlows(store, t.projectId));
    if (options.builtinHandlers !== undefined) options.builtinHandlers = options.builtinHandlers !== false;
    if (options.engine !== undefined && options.engine !== 'playwright' && options.engine !== 'webdriver') throw new Error('engine must be playwright or webdriver');
    // Only what this run asks for on top of the test's own settings needs its feature: saved tests keep running.
    if (options.engine === 'webdriver') features.require(t.projectId, 'webdriver');
    if ((options.browser !== undefined && options.browser !== 'chromium') || options.channel !== undefined) features.require(t.projectId, 'browsers');
    if (options.device && options.device !== 'desktop') features.require(t.projectId, 'phones');
    if (options.accessibility && options.accessibility.mode !== 'off') features.require(t.projectId, 'a11y');
    if (options.testRetries) features.require(t.projectId, 'retries');
    if (!features.on(t.projectId, 'heal')) options.aiHealing = 'off';
    if (options.engine === 'webdriver') {
      if (t.platform && t.platform !== 'web') throw new Error('The WebDriver engine replays web tests; app tests already run over WebDriver');
      if (liveSessionId) throw new Error('Replaying inside the recording session uses its own browser; turn off "run in the recording session" to run on a WebDriver server.');
      options.webdriver = checkStudioWebDriverTarget(options.webdriver);
      resolveWebDriverUrl(options.webdriver.url, allowedWebDriverUrls()); // not allowed: 400 before anything starts
    } else delete options.webdriver;
    if (options.browser !== undefined) {
      if (!isBrowserName(options.browser)) throw new Error('browser must be chromium, firefox or webkit');
      if (options.browser !== 'chromium' && liveSessionId) throw new Error(`Replaying inside the recording session uses its Chromium browser; turn off "run in the recording session" to run in ${browserLabel(options.browser)}.`);
      if (!browserInstalled(options.browser)) throw new Error(`${browserLabel(options.browser)} is not installed on the studio's machine. Install it with "npx playwright install --with-deps ${options.browser}".`);
    }
    if (options.channel !== undefined) {
      if (!isBrowserChannel(options.channel)) throw new Error(`channel must be one of ${BROWSER_CHANNELS.join(', ')}`);
      if ((options.browser ?? 'chromium') !== 'chromium') throw new Error('A browser channel (Chrome, Edge) needs the Chromium engine');
      if (liveSessionId) throw new Error(`Replaying inside the recording session uses its Chromium browser; turn off "run in the recording session" to run in ${channelLabel(options.channel)}.`);
      if (!channelInstalled(options.channel)) throw new Error(`${channelInstallHint(options.channel)} (on the studio's machine)`);
    }
    const live = liveSessionId ? session(req, liveSessionId) : undefined;
    const vault = vaultFor(t);
    if (live) vault.mergeFrom(live.vault);
    if (options.device !== undefined && options.device !== '') parseDeviceOverride(options.device); // unknown device: 400 before anything starts
    // A live replay runs in the recording browser, on whatever site it is on: no environment swap. Desktop apps have no site.
    const env = live || t.platform === 'windows' ? undefined : environmentForRun({ store, keys: secretKeys, tenant: cfg.tenant ?? 'default' }, t.projectId, options.environment, options.confirmProtected);
    // Environment secrets win over ones remembered from recording: they are what that environment needs.
    if (env) for (const [k, v] of Object.entries(env.secrets)) vault.set(k, v);
    const { test: runTest, variables } = applyEnvironment(withFlows(t), env, options.variables);
    // Whole-test retries: a failed attempt is re-run (fresh data, same settings) when the retry policy says a re-run can help.
    // They sit above exception handling: step rules, built-ins and step retries all run inside each attempt first.
    const policy = retryPolicyFrom(options, !!live);
    if (t.platform === 'windows' && !windowsApps.length) throw new Error('Windows desktop runs are off on this server. Set WINDOWS_APPS to the apps it may launch (see docs/WINDOWS.md).');
    // The workspace's own model (or the studio default), fixed for the whole run and its retries.
    const runAi = aiFor(t.projectId);
    const runEngine = (attempt: number, prev?: Execution) => {
      // A fixed seed reproduces the first attempt; later attempts derive their own, so a retry does not clash with data the failed attempt created.
      const seed = attempt > 1 && options.seed ? `${options.seed}/retry${attempt}` : options.seed;
      const engine = createEngine(runTest, { ...options, ...(seed !== undefined ? { seed } : {}), variables }, {
        artifactsDir, vault, livePages: t.platform === 'windows' || !live?.pages.size ? undefined : live.pages, liveHasTouch: live?.hasTouch, ai: runAi, fileRoots: [uploadsDir],
        sessions: flowSessions, snapshots: { store: snapshots, tenant: tenantId, missing: 'save', by: p.user.id }, network,
        exceptions: exceptionPolicyForRun(store, t.projectId),
        mcp: features.on(t.projectId, 'mcp') ? mcpService?.runnerFor(t.projectId) : undefined,
        // Windows apps: only allow-listed apps, and only the server's own driver URL (never one from a shared test).
        desktop: { allowedApps: windowsApps, driverUrl: windowsDriverUrl, trustTestDriverUrl: false },
      });
      if (env) {
        engine.execution.environment = { id: env.id, name: env.name, ...(env.baseUrl ? { baseUrl: env.baseUrl } : {}) };
        engine.execution.logs.push({ ts: Date.now(), level: 'info', message: `Environment: ${env.name}${env.baseUrl ? ` (${env.baseUrl})` : ''}` });
      }
      engine.execution.workspaceId = t.projectId;
      engine.execution.startedBy = p.user.id;
      if (policy.retries > 0) engine.execution.attempt = attempt;
      if (prev) {
        engine.execution.retryOf = prev.id;
        engine.execution.logs.push({ ts: Date.now(), level: 'info', message: `Attempt ${attempt} of ${1 + policy.retries}: ${prev.retry?.reason ?? 'retrying'}` });
      }
      if (t.quarantine) engine.execution.quarantined = true;
      return engine;
    };
    const first = runEngine(1);
    const chain: string[] = [];
    const earlier: Execution[] = [];
    const prevMode = live?.mode;
    if (live) await live.setMode('off'); // never record our own replay
    const stopped = () => chain.some((id) => stopRequested.has(id));
    const finish = (e: Execution) => {
      for (const id of chain) stopRequested.delete(id);
      let cur = store.getTest(t.id);
      const autoApplied = new Set<string>();
      if (runAi && options.aiHealing === 'auto' && e.healProposals?.length && cur) {
        // Only heals that pass the deterministic gate are applied; the rest stay pending for review.
        let applied = 0;
        for (const h of selectAutoApplicable(e.healProposals, cfg.autoHeal ?? autoHealPolicyFromEnv())) {
          if (h.flowId) {
            // A fix inside shared steps changes the flow (same workspace only), for every test that uses it.
            const f = store.getTest(h.flowId);
            if (!f || f.projectId !== t.projectId) continue;
            try { const nf = store.saveTest({ ...applyHealProposal(f, h), updatedBy: p.user.id }); pushTest(nf); h.status = 'accepted'; applied++; autoApplied.add(h.id); } catch { /* step removed meanwhile */ }
            continue;
          }
          try { if (cur) { cur = applyHealProposal(cur, h); h.status = 'accepted'; applied++; autoApplied.add(h.id); } } catch { /* step removed meanwhile */ }
        }
        if (cur && applied) {
          store.saveTest(cur); pushTest(cur);
          access.log(p, { workspaceId: cur.projectId, action: 'heal.auto_applied', targetType: 'execution', targetId: e.id, testId: t.id, details: { name: t.name, count: applied } });
        }
      }
      store.saveExecution(e);
      // A test moved to another workspace mid-run reports there.
      const wsNow = cur?.projectId ?? t.projectId;
      const record = runFromExecution(e, { ...t, ...(cur ? { name: cur.name } : {}), projectId: wsNow }, { autoApplied, earlier });
      if (record) {
        store.saveRun(record);
        try { logService?.observe(wsNow, [record]); } catch { /* best-effort */ }
        broadcastTo(wsNow, { t: 'runsChanged', workspaceId: wsNow }); alerts?.onRuns(wsNow, [record]);
      }
      broadcastTo(wsNow, { t: 'execution', execution: e });
      access.log(p, { workspaceId: wsNow, action: 'run.finished', targetType: 'execution', targetId: e.id, testId: t.id, details: { name: t.name, status: record?.outcome ?? e.status, ...(earlier.length ? { attempts: earlier.length + 1 } : {}) } });
      if (live && prevMode) void live.setMode(prevMode === 'off' ? 'record' : prevMode);
    };
    /** Starts an attempt now, or queues it for a free slot (a retry queues like any other run). */
    const launch = (engine: Engine, attempt: number) => {
      chain.push(engine.execution.id);
      runs.set(engine.execution.id, engine);
      engine.on('update', (e) => broadcastTo(t.projectId, { t: 'execution', execution: e }));
      if (attempt === 1) access.log(p, { workspaceId: t.projectId, action: 'run.started', targetType: 'execution', targetId: engine.execution.id, testId: t.id, details: { name: t.name } });
      const begin = () => {
        activeRuns++;
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; engine.stop(); }, cfg.executionTimeoutMs ?? 5 * 60_000);
        void engine.run().then(async (e) => {
          clearTimeout(timeout);
          // Server logs for this attempt, before deciding on a retry: a known server bug is not retried.
          if (logService && e.status !== 'stopped') {
            await logService.enrich(e, t.projectId, t.actions.map((a) => a.name || describeAction(a)), (s) => vault.mask(s));
            broadcastTo(t.projectId, { t: 'execution', execution: e });
          }
          runs.delete(e.id);
          // Retry? Never after someone pressed Stop, and never once the server is shutting down.
          const userStopped = stopped() || (e.status === 'stopped' && !timedOut);
          if (e.status !== 'passed' && !userStopped && !closing) {
            const d = decideRetry(e, attempt, policy, t.actions.map((a) => a.name || describeAction(a)));
            if (policy.retries > 0) {
              e.retry = { retried: d.retry, reason: d.reason };
              e.logs.push({ ts: Date.now(), level: d.retry ? 'warn' : 'info', message: d.reason });
            }
            if (d.retry) {
              store.saveExecution(e);
              broadcastTo(t.projectId, { t: 'execution', execution: e });
              earlier.push(e);
              // The slot is freed now (finally below); the next attempt waits its delay, then takes a slot like any run.
              setTimeout(() => {
                try {
                  if (!stopped() && !closing && store.getTest(t.id)) launch(runEngine(attempt + 1, e), attempt + 1);
                  else finish(e);
                } catch { finish(e); }
              }, retryDelayFor(policy, attempt + 1));
              return;
            }
          }
          finish(e);
        }).catch((err: unknown) => {
          // The engine or the bookkeeping above failed: free the slot and say so, instead of an
          // unhandled rejection that would leave the run "running" forever (or stop the server).
          clearTimeout(timeout);
          runs.delete(engine.execution.id);
          const e = engine.execution;
          if (e.status === 'running' || e.status === 'queued') {
            e.status = 'failed';
            e.finishedAt = Date.now();
            e.logs.push({ ts: Date.now(), level: 'error', message: `Run stopped by an internal error: ${(err as Error)?.message ?? String(err)}` });
          }
          try { store.saveExecution(e); } catch { /* store unavailable */ }
          broadcastTo(t.projectId, { t: 'execution', execution: e });
          if (live && prevMode) void live.setMode(prevMode === 'off' ? 'record' : prevMode).catch(() => {});
        }).finally(() => { activeRuns--; pumpRuns(); });
      };
      if (activeRuns < maxRunning && !runQueue.length) begin();
      else {
        runQueue.push({ id: engine.execution.id, workspaceId: t.projectId, begin });
        engine.execution.logs.push({ ts: Date.now(), level: 'info', message: `Waiting for a free slot (${runQueue.length} in the queue, ${maxRunning} run at once)` });
        broadcastTo(t.projectId, { t: 'execution', execution: engine.execution });
      }
    };
    launch(first, 1);
    return { executionId: first.execution.id, ...(first.execution.status === 'queued' && runQueue.some((q) => q.id === first.execution.id) ? { queued: runQueue.length } : {}) };
  }));
  // --- visual snapshots: baselines --------------------------------------------------
  const BROWSERS = ['chromium', 'firefox', 'webkit'];
  const browserQ = (v: unknown) => {
    const b = v === undefined || v === '' ? 'chromium' : String(v);
    if (!BROWSERS.includes(b)) throw new Error('browser must be chromium, firefox or webkit');
    return b;
  };
  const snapshotStep = (t: TestCase, actionId: string) => {
    const a = t.actions.find((x) => x.id === actionId);
    if (!a || a.type !== 'snapshot') throw notFound('snapshot step');
    return a;
  };
  /** The approved baseline image of a snapshot step (viewer). */
  app.get('/api/tests/:id/snapshots/:actionId', wrap(async (req, res) => {
    const t = test(req, req.params.id, 'viewer');
    snapshotStep(t, req.params.actionId);
    const key = { tenant: tenantId, testId: t.id, actionId: req.params.actionId, browser: browserQ(req.query.browser) };
    if (req.query.meta !== undefined) return (await snapshots.meta(key)) ?? null;
    const png = await snapshots.get(key);
    if (!png) throw notFound('baseline');
    res.setHeader('Cache-Control', 'no-store');
    res.type('png').send(png);
    return undefined;
  }));
  /** Forget a baseline: the next run takes a fresh one (editor). */
  app.delete('/api/tests/:id/snapshots/:actionId', wrap(async (req) => {
    const p = who(req);
    const t = test(req, req.params.id, 'editor');
    snapshotStep(t, req.params.actionId);
    const browser = browserQ(req.query.browser);
    await snapshots.delete({ tenant: tenantId, testId: t.id, actionId: req.params.actionId, browser });
    access.log(p, { workspaceId: t.projectId, action: 'visual.baseline_reset', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, step: req.params.actionId, browser } });
    return { ok: true };
  }));
  /**
   * Approve a run's screenshot as the new baseline for that step and browser
   * (editor). The image comes from the run's own artifacts, so what was
   * reviewed is exactly what becomes the baseline.
   */
  app.post('/api/executions/:id/steps/:index/approve-snapshot', wrap(async (req) => {
    const p = who(req);
    const e = execution(req, req.params.id, 'editor');
    const step = e.steps[Number(req.params.index)];
    if (!step?.visual?.actual) throw new Error('This step has no screenshot to approve');
    const t = test(req, e.testId, 'editor');
    snapshotStep(t, step.actionId);
    const file = path.resolve(artifactsDir, step.visual.actual);
    if (!file.startsWith(path.resolve(artifactsDir) + path.sep)) throw new Error('Invalid screenshot path');
    const png = readFileSync(file);
    const browser = step.visual.browser ?? 'chromium';
    await snapshots.put({ tenant: tenantId, testId: t.id, actionId: step.actionId, browser }, png, { by: p.user.id, fromExecution: e.id });
    step.visual.approved = { by: p.user.id, at: Date.now() };
    if (!runs.has(e.id)) store.saveExecution(e);
    broadcastTo(t.projectId, { t: 'execution', execution: e });
    access.log(p, { workspaceId: t.projectId, action: 'visual.baseline_approved', targetType: 'execution', targetId: e.id, testId: t.id, details: { name: t.name, step: step.index + 1, browser, diff: step.visual.diffRatio ?? null } });
    return { ok: true, visual: step.visual };
  }));

  // --- AI: healing review -----------------------------------------------------------
  /** An execution the caller may see (viewer) or act on (editor), judged by its test's current workspace. */
  const execution = (req: express.Request, id: string, need: Role) => {
    const e = runs.get(id)?.execution ?? store.getExecution(id);
    if (!e) throw notFound('execution');
    access.require(who(req), store.getTest(e.testId)?.projectId ?? e.workspaceId, need, 'execution');
    return e;
  };
  const decideHeal = (req: express.Request, execId: string, healId: string, accept: boolean) => {
    const p = who(req);
    const e = execution(req, execId, 'editor');
    const h = e.healProposals?.find((x) => x.id === healId);
    if (!h) throw new Error('No such heal proposal');
    if (h.status !== 'pending') throw new Error(`Proposal already ${h.status}`);
    let t = test(req, e.testId, 'editor');
    if (accept && h.flowId) {
      const f = test(req, h.flowId, 'editor');
      if (f.projectId !== t.projectId) throw new HttpError(400, 'Those shared steps are in another workspace');
      pushTest(store.saveTest({ ...applyHealProposal(f, h), updatedBy: p.user.id }));
    } else if (accept) { t = store.saveTest({ ...applyHealProposal(t, h), updatedBy: p.user.id }); pushTest(t); }
    h.status = accept ? 'accepted' : 'rejected';
    store.saveExecution(e);
    store.setHealOutcome(e.id, h.id, h.status, p.user.id, Date.now());
    broadcastTo(t.projectId, { t: 'execution', execution: e });
    access.log(p, { workspaceId: t.projectId, action: accept ? 'heal.accepted' : 'heal.rejected', targetType: 'execution', targetId: e.id, testId: t.id, details: { name: t.name } });
    return { test: t, execution: e };
  };
  app.post('/api/executions/:id/heals/:healId/accept', wrap((req) => decideHeal(req, req.params.id, req.params.healId, true)));
  app.post('/api/executions/:id/heals/:healId/reject', wrap((req) => decideHeal(req, req.params.id, req.params.healId, false)));
  app.post('/api/executions/:id/heals/accept-all', wrap((req) => {
    const e = execution(req, req.params.id, 'editor');
    let out = { test: test(req, e.testId, 'editor'), execution: e };
    for (const h of e.healProposals ?? []) if (h.status === 'pending') out = decideHeal(req, e.id, h.id, true);
    return out;
  }));

  // --- AI: prompt-driven editing ---------------------------------------------------------
  app.get('/api/status', wrap(() => ({ liveBrowser: liveBrowserAvailable(), browsers: browserInfo(), channels: channelInfo(), playwright: playwrightVersion(), ai: { enabled: !!aiResolver.fallback, model: aiResolver.fallback?.name ?? null }, grid: gridHub ? { enabled: true, endpoint: '/wd/hub' } : { enabled: false }, scripts: scripts ? { enabled: true, executor: scripts.executorId } : { enabled: false }, monitors: monitorService ? { enabled: true, local: monitorService.localEnabled } : { enabled: false }, mcp: { enabled: !!mcpService }, welcome: cfg.welcome === true })));
  // ?workspace=<id>: the model that workspace uses (its own choice or the studio default).
  app.get('/api/ai/status', wrap((req) => {
    const ws = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
    if (ws) access.require(who(req), ws, 'viewer');
    const d = aiResolver.describe(ws);
    return { enabled: !!d.model, model: d.model?.name ?? null, source: d.source };
  }));
  mountAiRoutes(app, { store, access, wrap, who, keys: secretKeys, tenant: cfg.tenant ?? 'default', ai: aiResolver, broadcastTo });
  const AI_OFF = 'AI is not set up for this workspace. A workspace owner can choose a provider on the AI model page, or the studio can be started with AI_PROVIDER and a key (see docs/AI-PROVIDERS.md).';
  app.post('/api/tests/:id/ai/edit', wrap(async (req) => {
    const t = test(req, req.params.id, 'editor');
    const ai = aiFor(t.projectId);
    if (!ai) throw new AiUnavailableError(AI_OFF);
    const instruction = String(req.body.instruction ?? '').trim();
    if (!instruction) throw new Error('Describe the change you want');
    if (instruction.length > 4000) throw new Error('Instruction too long (max 4000 characters)');
    // With a live recording session, let the model see what is on the page.
    const live = req.body.sessionId ? session(req, String(req.body.sessionId)) : undefined;
    const pageElements = live instanceof RecorderSession && live.page ? await snapshotFrame(live.page.mainFrame(), `e${Date.now().toString(36)}`).catch(() => undefined) : undefined;
    // The AI may add steps that call the workspace's MCP tools: only those allowed in tests.
    const mcpTools = mcpService && features.on(t.projectId, 'mcp') ? store.listMcpServers(t.projectId).flatMap((s) => s.tools.filter((x) => !toolBlocked(s, x.name, 'tests')).map((x) => ({ server: s.key, tool: x.name, description: x.description.slice(0, 1000), inputSchema: x.inputSchema }))).slice(0, 60) : undefined;
    const p = await proposeEdit(ai, t, instruction, pageElements, mcpTools);
    edits.set(p.id, p);
    return p;
  }));
  app.post('/api/ai/edits/:id/accept', wrap((req) => {
    const caller = who(req);
    const p = edits.get(req.params.id);
    if (!p) throw new Error('This proposal expired; ask again');
    const t = test(req, p.testId, 'editor');
    if (t.updatedAt !== p.baseUpdatedAt) throw new Error('The test changed after this proposal was made; ask again');
    if (p.operations.some((o) => o.error)) throw new Error('Some operations were invalid; ask again or edit manually');
    edits.delete(p.id);
    const saved = store.saveTest({ ...t, ...p.after, updatedBy: caller.user.id });
    for (const s of sessions.values()) if (s.testId === saved.id) { s.actions = structuredClone(saved.actions); s.emit('actions', s.actions); }
    pushTest(saved);
    access.log(caller, { workspaceId: t.projectId, action: 'ai.edit_accepted', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, instruction: p.instruction.slice(0, 200) } });
    return saved;
  }));
  app.post('/api/ai/edits/:id/reject', wrap((req) => {
    const p = edits.get(req.params.id);
    if (p) { test(req, p.testId, 'editor'); edits.delete(req.params.id); }
  }));

  // --- accessibility: AI explanation of one violation -----------------------------------
  app.post('/api/executions/:id/a11y/:ruleId/explain', wrap(async (req) => {
    const e = execution(req, req.params.id, 'editor');
    const ai = aiFor(store.getTest(e.testId)?.projectId ?? e.workspaceId);
    if (!ai) throw new AiUnavailableError(AI_OFF);
    if (!ai.adviseA11y) throw new AiUnavailableError(`${ai.name} cannot explain accessibility issues`);
    if (runs.has(e.id)) throw new Error('Wait for the run to finish');
    const v = e.accessibility?.violations.find((x) => x.id === req.params.ruleId);
    if (!v) throw notFound('accessibility violation');
    if (!v.ai) {
      await adviseViolation(ai, v);
      store.saveExecution(e);
      const ws = store.getTest(e.testId)?.projectId ?? e.workspaceId;
      if (ws) broadcastTo(ws, { t: 'execution', execution: e });
    }
    return v;
  }));

  app.post('/api/executions/:id/stop', wrap((req) => {
    const e = execution(req, req.params.id, 'editor');
    // Also cancels any whole-test retry still to come for this run.
    stopRequested.add(e.id);
    setTimeout(() => stopRequested.delete(e.id), 10 * 60_000).unref?.();
    runs.get(e.id)?.stop();
    // A queued run that is stopped starts at once and ends straight away, instead of waiting its turn.
    const qi = runQueue.findIndex((q) => q.id === e.id);
    if (qi >= 0) { const [q] = runQueue.splice(qi, 1); q.begin(); }
  }));
  app.get('/api/executions/:id', wrap((req) => execution(req, req.params.id, 'viewer')));
  app.get('/api/tests/:id/executions', wrap((req) => store.listExecutions(test(req, req.params.id, 'viewer').id)));

  /**
   * The workspaces a file under artifacts/ belongs to: a run's folder (artifacts/<executionId>/…), or a
   * recording screenshot (artifacts/<recordingId>-<stepId>.jpg) of a live recording or of a saved test.
   */
  const shotOwners = new Map<string, { at: number; ws: string[] }>();
  const artifactWorkspaces = (parts: string[]): string[] => {
    const first = parts[0];
    const e = runs.get(first)?.execution ?? store.getExecution(first);
    if (e) { const w = store.getTest(e.testId)?.projectId ?? e.workspaceId; return w ? [w] : []; }
    const check = store.getSiteCheck(first);
    if (check) return [check.workspaceId];
    if (parts.length !== 1 || !/^rec-[\w-]+\.(jpe?g|png)$/i.test(first)) return [];
    for (const [id, meta] of sessionMeta) if (first.startsWith(`${id}-`)) return [meta.workspaceId];
    const hit = shotOwners.get(first);
    if (hit && Date.now() - hit.at < 60_000) return hit.ws;
    const ws = [...new Set(store.listTests().filter((t) => t.actions.some((a) => a.metadata?.screenshot === first)).map((t) => t.projectId))];
    if (shotOwners.size > 5000) shotOwners.clear();
    if (ws.length) shotOwners.set(first, { at: Date.now(), ws }); // unknown files are looked up again (a test may be saved any moment)
    return ws;
  };

  // --- static -------------------------------------------------------------------------
  // Run screenshots live under artifacts/<executionId>/ and are visible to whoever can see that run.
  // Single-user mode keeps them open, as before (the UI loads them with plain <img> tags).
  if (auth.mode !== 'none') {
    // Deny by default: a file is served only when we know whose it is and the caller can see that workspace.
    // The path is decoded first, as the file server will: "exec-1%2Fstep-1.png" is exec-1/step-1.png.
    app.use('/artifacts', (req, res, next) => {
      const p = auth.authenticate(req);
      if (!p) return res.status(401).end();
      let rel: string;
      try { rel = decodeURIComponent(req.path); } catch { return res.status(400).end(); }
      if (rel.includes('\0')) return res.status(404).end();
      const parts = rel.split(/[\\/]+/).filter(Boolean);
      if (!parts.length || parts.some((x) => x === '..' || x === '.')) return res.status(404).end();
      const ws = artifactWorkspaces(parts);
      if (!ws.some((w) => access.can(p, w, 'viewer'))) return res.status(404).end();
      next();
    });
  }
  app.use('/artifacts', express.static(artifactsDir, { fallthrough: false }));
  app.use('/fixtures', express.static(path.join(ROOT, 'fixtures/site')));
  const web = path.join(ROOT, 'web/dist');
  if (existsSync(web)) {
    // Built files carry a hash of their content in the name, so a browser may keep them for good;
    // a missing one is gone (the studio was updated), never the start page.
    app.use('/assets', express.static(path.join(web, 'assets'), { immutable: true, maxAge: '1y' }), (_req, res) => { res.status(404).end(); });
    app.use(express.static(web));
    app.get('*', (_req, res) => res.sendFile(path.join(web, 'index.html')));
  }

  await new Promise<void>((r) => server.listen(cfg.port, cfg.host ?? '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  listenPort = port;
  return {
    port,
    scripts,
    monitors: monitorService,
    store,
    sessions,
    access,
    authMode: auth.mode,
    alerts,
    grid: gridHub,
    reports,
    siteChecks,
    backups,
    async close() {
      closing = true;
      await backups?.close();
      await writer?.close();
      await scripts?.close();
      await siteChecks.close();
      await monitorService?.close();
      await mcpService?.close();
      await agentService?.close();
      reports.close();
      await gridHub?.close();
      gateway?.close();
      for (const s of sessions.values()) await s.stop();
      // Let in-flight alert deliveries finish (bounded: they retry for up to ~15 s).
      if (alerts) await Promise.race([alerts.idle(), new Promise((r) => setTimeout(r, 5000))]);
      runQueue.length = 0; // queued runs never start
      for (const r of runs.values()) r.stop();
      store.close();
      for (const c of clients.keys()) c.terminate();
      wss.close();
      // close() alone waits for every keep-alive socket a browser still holds open;
      // after WebSockets are gone nothing useful is left on them.
      const closed = new Promise((r) => server.close(r));
      server.closeAllConnections();
      await closed;
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 3000);
  // Default to loopback so the studio is not reachable from the network. Set HOST
  // (e.g. 0.0.0.0) to expose it, in which case a STUDIO_TOKEN is required.
  const host = process.env.HOST ?? '127.0.0.1';
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const authMode = (process.env.AUTH_MODE ?? 'none') as AuthMode;
  if (!AUTH_MODES.includes(authMode)) { console.error(`AUTH_MODE must be ${AUTH_MODES.join(', ')} (got "${authMode}")`); process.exit(1); }
  let sso: SsoServiceOptions;
  try { sso = ssoFromEnv(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  if (sso.connectors.length && authMode !== 'local' && authMode !== 'sso') console.warn(`SSO_* settings are ignored with AUTH_MODE=${authMode}; use AUTH_MODE=sso (or local, for passwords and SSO).`);
  if (authMode === 'sso' && !sso.connectors.length) {
    console.error('AUTH_MODE=sso needs at least one provider: SSO_GOOGLE_CLIENT_ID, SSO_MICROSOFT_CLIENT_ID or SSO_OIDC_CLIENT_ID (see docs/SSO.md).');
    process.exit(1);
  }
  if (sso.connectors.length && !isLoopback && !sso.publicUrl) console.warn('Set PUBLIC_URL (e.g. https://healwright.example.com) so SSO redirect URLs match what you registered with the provider.');
  const token = authMode === 'none' ? process.env.STUDIO_TOKEN : undefined;
  if (authMode !== 'none' && process.env.STUDIO_TOKEN) console.warn(`STUDIO_TOKEN is ignored with AUTH_MODE=${authMode}; use personal API tokens for CI.`);
  const proxyAuth: ProxyAuthOptions = {
    emailHeader: process.env.AUTH_PROXY_EMAIL_HEADER, nameHeader: process.env.AUTH_PROXY_NAME_HEADER,
    secret: process.env.AUTH_PROXY_SECRET, admins: process.env.AUTH_ADMINS?.split(',').map((a) => a.trim()).filter(Boolean),
  };
  if (!isLoopback && authMode === 'none' && !token) {
    console.error('Refusing to bind to a non-loopback address without a token or sign-in.');
    console.error('Set AUTH_MODE=local for team accounts, or STUDIO_TOKEN=<secret> for a shared token, or unset HOST to stay on localhost.');
    process.exit(1);
  }
  if (!isLoopback && authMode === 'proxy' && !proxyAuth.secret) {
    console.error('AUTH_MODE=proxy on a network address needs AUTH_PROXY_SECRET, so identity headers cannot be forged by clients that bypass the proxy.');
    process.exit(1);
  }
  let browserNetwork: BrowserNetworkPolicy;
  try { browserNetwork = browserNetworkFromEnv(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  if (!isLoopback && authMode !== 'none' && browserNetwork.mode !== 'public') {
    console.warn('Shared studio: anyone who can edit a test can point the server\'s browser at your internal network. Set BROWSER_NETWORK=public (and BROWSER_ALLOWED_HOSTS for internal sites you test) to prevent it.');
  }
  const allowedHosts = process.env.ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean);
  const encryptAtRest = process.env.ENCRYPT_AT_REST !== 'false';
  const rateLimit = process.env.RATE_LIMIT === 'off' ? false as const : undefined;
  // EXTENSION_ORIGINS replaces the default list: "chrome-extension://<id>,…", or "" to turn extension access off.
  const extensionOrigins = process.env.EXTENSION_ORIGINS !== undefined ? process.env.EXTENSION_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean) : undefined;
  // Alerts: INTEGRATION_ALLOWED_HOSTS lets integrations reach private hosts (a self-hosted Jira); ALERTS=off turns them off.
  const integrations = process.env.ALERTS === 'off' ? false as const : {
    allowedHosts: process.env.INTEGRATION_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean),
    publicUrl: process.env.PUBLIC_URL,
  };
  // Server logs: LOGS=off turns them off; LOG_ALLOWED_HOSTS lets sources reach a private Splunk/Loki/Elasticsearch (default: INTEGRATION_ALLOWED_HOSTS).
  const logs = process.env.LOGS === 'off' ? false as const : {
    allowedHosts: (process.env.LOG_ALLOWED_HOSTS ?? process.env.INTEGRATION_ALLOWED_HOSTS)?.split(',').map((h) => h.trim()).filter(Boolean),
  };
  // QA planner: PLANNER=off turns it off; CONFLUENCE_ALLOWED_HOSTS lets it read a self-hosted Confluence on a private network.
  let featureDefaults: FeatureDefaults;
  try { featureDefaults = featureDefaultsFromEnv(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  const planner = process.env.PLANNER === 'off' ? false as const : {
    allowedHosts: process.env.CONFLUENCE_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean),
    confluence: process.env.CONFLUENCE_IMPORT !== 'off',
  };
  // A promise nobody awaited that fails (a browser closed mid-step, a socket gone) must not take the
  // whole studio down with every running test: log it and keep serving.
  process.on('unhandledRejection', (e) => { console.error('Unhandled rejection (the server keeps running):', e); });
  let scripts: ScriptsConfig | false;
  let backups: BackupsConfig | false;
  let storage: StorageKind | undefined;
  try { storage = storageFromEnv(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  try { keepRunsFromEnv(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  try { backups = backupsFromEnv(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  try { scripts = scriptsFromEnv({ loopback: isLoopback, authMode }); } catch (e) { console.error((e as Error).message); process.exit(1); }
  const dataDir = process.env.DATA_DIR ?? path.join(ROOT, 'data');
  // Before touching the data: a second studio started by mistake must not restore or back up under the first one.
  await new Promise<void>((resolve) => {
    const probe = createServer().once('error', (e) => { console.error(`The studio could not start: ${(e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `port ${port} is already in use (EADDRINUSE). Is it already running?` : e.message}`); process.exit(1); });
    probe.listen(port, host, () => probe.close(() => resolve()));
  });
  let studio: Awaited<ReturnType<typeof startServer>> | undefined;
  startServer({ featureDefaults, welcome: process.env.WELCOME !== 'off', port, host, dataDir, storage, token, allowedHosts, encryptAtRest, rateLimit, extensionOrigins, auth: authMode, proxyAuth, sso, setupToken: process.env.SETUP_TOKEN, integrations, browserNetwork, planner, logs, grid: process.env.GRID === 'off' ? false : undefined, scripts, backups }).then((s) => {
    studio = s;
    // Whatever ends the process (a signal, process.exit, a crash), what is still only in memory is written first.
    process.on('exit', () => s.store.flushNow());
    const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    const suffix = token ? `/?token=${encodeURIComponent(token)}` : '';
    console.log(`healwright studio on http://${shown}:${s.port}${suffix}`);
    if (!isLoopback && authMode === 'none') console.log('Exposed on the network: the token above is required.');
    if (authMode === 'local' && !s.store.listUsers().some((u) => s.store.getCredential(u.id))) console.log('Sign-in is on. Open the studio to create the first admin account.');
    if (authMode === 'sso' || (authMode === 'local' && sso.connectors.length)) {
      console.log(`Single sign-on: ${sso.connectors.map((c) => c.label).join(', ')}. Redirect URL(s) to register: ${sso.connectors.map((c) => `${sso.publicUrl ?? `http://${shown}:${s.port}`}/api/auth/sso/${c.id}/callback`).join(' ')}`);
      if (authMode === 'sso' && !sso.policy?.admins?.length && !s.store.listUsers().some((u) => u.admin && u.id !== 'local')) console.warn('No administrator yet: set AUTH_ADMINS=<your email> so the first sign-in can become admin.');
    }
    console.log(`Demo site: http://${shown}:${s.port}/fixtures/index.html`);
    if (backups) console.log(`Backups: every ${backups.everyHours ?? BACKUP_DEFAULTS.everyHours} hours to ${backupDir({ dataDir, dir: backups.dir })}, the newest ${backups.keep ?? BACKUP_DEFAULTS.keep} are kept`);
    if (s.scripts) console.log(`Script suites: on (${s.scripts.describeExecutor()})`);
    if (s.monitors) console.log(`Synthetic monitors: on (${s.monitors.localEnabled ? 'the studio runs them, plus any agents' : 'agents only'})`);
    if (s.grid) console.log(`WebDriver grid: http://${shown}:${s.port}/wd/hub (${s.grid.browsers().map((b) => `${b.browserName} ${b.version ?? ''}`.trim()).join(', ') || 'no local browsers: install chromedriver'}${s.grid.relays.length ? `; relays: ${s.grid.relays.map((r) => r.name).join(', ')}` : ''})`);
  }).catch((e) => {
    console.error(`The studio could not start: ${(e as Error).message}`);
    if (existsSync(backupDir({ dataDir, dir: backups ? backups.dir : undefined }))) console.error('If its data is damaged, go back to a backup: npx healwright backup list (docs/BACKUPS.md)');
    process.exit(1);
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    studio?.store.flushNow(); // first: the rest can be cut short by a second signal or an impatient supervisor
    // Docker kills the process 10 s after asking it to stop.
    await Promise.race([
      (async () => { await studio?.close(); await closeBrowser(); })().catch((e) => console.error('Stopping:', (e as Error).message)),
      new Promise((r) => setTimeout(r, 8000)),
    ]);
    process.exit(0);
  };
  // SIGHUP: the terminal window was closed.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, shutdown);
}

/** Whole-test retry settings for a studio run, checked and clamped. Replays inside a recording session never retry (its page state moved on). */
export function retryPolicyFrom(o: ExecutionOptions, live: boolean): RetryPolicy {
  const n = (v: unknown, name: string, max: number) => {
    if (v === undefined || v === null) return 0;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`${name} must be a whole number from 0`);
    return Math.min(max, v);
  };
  const retries = n(o.testRetries, 'testRetries', MAX_RETRIES);
  if (o.retryOn !== undefined && !isRetryOn(o.retryOn)) throw new Error('retryOn must be transient or any');
  return { retries: live ? 0 : retries, retryOn: o.retryOn ?? 'transient', delayMs: n(o.retryDelayMs, 'retryDelayMs', MAX_RETRY_DELAY_MS) };
}
