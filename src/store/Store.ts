import type { ExceptionPolicy } from '../exceptions/types.js';
import { repairStoredTest } from '../model/validate.js';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { newId, type Execution, type TestCase } from '../model/actions.js';
import { newestFirst } from './page.js';
import { isSealed, seal, unseal, type KeyProvider } from './crypto.js';
import type { ActivityEvent, ActivityQuery, AuthToken, Comment, Credential, Invite, Membership, User, Workspace } from '../team/types.js';
import type { HealOutcome, RunBatch, RunQuery, RunRecord } from '../insights/types.js';
import type { AlertState, Delivery, Integration } from '../integrations/types.js';
import type { Environment } from '../envs/types.js';
import type { DataSet } from '../data/types.js';
import type { RememberedSecrets } from '../envs/remembered.js';
import { comparable, SITE_CHECK_LIMITS, type SiteCheck, type SiteWatch } from '../sitecheck/types.js';
import type { DomainPack, SourceDoc, TestPlan } from '../planner/types.js';
import { LOG_LIMITS, type KnownLogError, type LogSource } from '../logs/types.js';
import type { ScriptRun, ScriptSuite } from '../scripts/types.js';
import { MONITOR_LIMITS, type Monitor, type MonitorLocation, type MonitorRun } from '../monitor/types.js';
import type { WorkspaceAi, WorkspaceJudging } from '../ai/workspace.js';
import type { McpServer } from '../mcp/types.js';
import type { McpStore } from '../mcp/service.js';
import { MAX_DRAFTS_PER_WORKSPACE, type DefectDraft, type DefectStyleProfile } from '../defects/types.js';
import { AGENT_LIMITS, type AgentRun, type AgentSuite, type AgentTarget } from '../agentqa/types.js';
import { READINESS_LIMITS, type AuditEntry, type ReadinessTemplate, type Release } from '../readiness/types.js';
import { chain } from '../readiness/audit.js';
import type { DigestSchedule, ShareLink } from '../reports/types.js';
import type { WorkspaceFeatures } from '../features/catalog.js';

/**
 * Persistence port. The studio keeps its data in SQLite (SqliteStore.ts), or in
 * one JSON file where that is not available. docs/schema.sql holds the
 * PostgreSQL schema for an adapter that several servers share.
 */
export interface Store extends TestStore, TeamStore, RunHistoryStore, IntegrationStore, EnvironmentStore, PlannerStore, ExceptionStore, ScriptStore, DefectStyleStore, LogStore, MonitorStore, AiSettingsStore, AgentStore, ReadinessStore, ReportStore, FeatureStore, McpStore, RememberedStore, SiteCheckStore, DataSetStore {}

/** Passwords a person chose to have remembered for one recorded test (sealed). */
export interface RememberedStore {
  getRemembered(testId: string): RememberedSecrets | undefined;
  saveRemembered(r: RememberedSecrets): void;
  deleteRemembered(testId: string): boolean;
}

/** Website check-ups per workspace; the oldest are dropped past SITE_CHECK_LIMITS.kept. */
export interface SiteCheckStore {
  /** Newest first. */
  listSiteChecks(workspaceId?: string): SiteCheck[];
  getSiteCheck(id: string): SiteCheck | undefined;
  /** Saves, and returns the ids of older ones dropped to make room. */
  saveSiteCheck(c: SiteCheck): string[];
  deleteSiteCheck(id: string): boolean;
  /** Websites checked every week. */
  listSiteWatches(workspaceId?: string): SiteWatch[];
  getSiteWatch(id: string): SiteWatch | undefined;
  saveSiteWatch(w: SiteWatch): void;
  deleteSiteWatch(id: string): boolean;
}

/** Which features each workspace switched on or off (one record per workspace). */
export interface FeatureStore {
  getWorkspaceFeatures(workspaceId: string): WorkspaceFeatures | undefined;
  saveWorkspaceFeatures(f: WorkspaceFeatures): WorkspaceFeatures;
}

/**
 * Release readiness: each workspace's definition of done, its releases and a
 * hash-chained audit trail. A database adapter keys all by (tenant,
 * workspace), with (workspace, seq) unique on the audit table, and appends
 * audit entries in a transaction that reads the previous hash.
 */
export interface ReadinessStore {
  getReadinessTemplate(workspaceId: string): ReadinessTemplate | undefined;
  saveReadinessTemplate(t: ReadinessTemplate): ReadinessTemplate;
  listReleases(workspaceId: string): Release[];
  getRelease(id: string): Release | undefined;
  saveRelease(r: Release): Release;
  /** Adds the next link of the workspace's chain (seq, prevHash and hash are set here). */
  appendAudit(e: Omit<AuditEntry, 'seq' | 'prevHash' | 'hash'>): AuditEntry;
  /** Oldest first. */
  listAudit(q: { workspaceId: string; targetId?: string; since?: number }): AuditEntry[];
}

/** Stakeholder digest schedules and read-only share links (token hashes only), keyed by (tenant, workspace). */
export interface ReportStore {
  listDigestSchedules(workspaceId?: string): DigestSchedule[];
  getDigestSchedule(id: string): DigestSchedule | undefined;
  saveDigestSchedule(s: DigestSchedule): DigestSchedule;
  deleteDigestSchedule(id: string): boolean;
  listShareLinks(workspaceId: string): ShareLink[];
  getShareLink(id: string): ShareLink | undefined;
  findShareLinkByHash(tokenHash: string): ShareLink | undefined;
  saveShareLink(l: ShareLink): ShareLink;
}

/** Each workspace's AI provider and model (one record per workspace, keyed by tenant and workspace in a database). */
export interface AiSettingsStore {
  getWorkspaceAi(workspaceId: string): WorkspaceAi | undefined;
  saveWorkspaceAi(a: WorkspaceAi): WorkspaceAi;
  deleteWorkspaceAi(workspaceId: string): boolean;
  /** How the workspace judges AI agent tests (one judge, or a jury). */
  getWorkspaceJudging(workspaceId: string): WorkspaceJudging | undefined;
  saveWorkspaceJudging(j: WorkspaceJudging): WorkspaceJudging;
  deleteWorkspaceJudging(workspaceId: string): boolean;
}

/**
 * AI agent testing: agents under test (targets), suites of conversations and
 * their runs. A database adapter keys all three by (tenant, workspace); run
 * transcripts can live in object storage past a size limit.
 */
export interface AgentStore {
  listAgentTargets(workspaceId?: string): AgentTarget[];
  getAgentTarget(id: string): AgentTarget | undefined;
  saveAgentTarget(t: AgentTarget): AgentTarget;
  deleteAgentTarget(id: string): boolean;
  listAgentSuites(workspaceId?: string): AgentSuite[];
  getAgentSuite(id: string): AgentSuite | undefined;
  saveAgentSuite(s: AgentSuite): AgentSuite;
  /** Also drops the suite's runs. */
  deleteAgentSuite(id: string): boolean;
  /** Keeps the newest AGENT_LIMITS.runsPerSuite runs per suite. */
  saveAgentRun(r: AgentRun): AgentRun;
  getAgentRun(id: string): AgentRun | undefined;
  /** Newest first. */
  listAgentRuns(q: { workspaceId: string; suiteId?: string; limit?: number }): AgentRun[];
}

/**
 * Synthetic monitors, their runs, and the regional runner agents (locations)
 * of each workspace. A database adapter keys all three by (tenant, workspace)
 * and indexes locations by token hash.
 */
export interface MonitorStore {
  listMonitors(workspaceId?: string): Monitor[];
  getMonitor(id: string): Monitor | undefined;
  saveMonitor(m: Monitor): Monitor;
  /** Also drops the monitor's runs. */
  deleteMonitor(id: string): boolean;
  /** Keeps the newest MONITOR_LIMITS.runsPerMonitor runs per monitor. */
  saveMonitorRun(r: MonitorRun): MonitorRun;
  getMonitorRun(id: string): MonitorRun | undefined;
  /** Newest first. */
  listMonitorRuns(q: { workspaceId: string; monitorId?: string; limit?: number }): MonitorRun[];
  listMonitorLocations(workspaceId?: string): MonitorLocation[];
  getMonitorLocation(id: string): MonitorLocation | undefined;
  findMonitorLocationByToken(tokenHash: string): MonitorLocation | undefined;
  saveMonitorLocation(l: MonitorLocation): MonitorLocation;
  deleteMonitorLocation(id: string): boolean;
}

/** Connected logging tools and the team's known errors, per workspace. A database adapter keys known errors by (tenant, workspace, fingerprint). */
export interface LogStore {
  listLogSources(workspaceId?: string): LogSource[];
  getLogSource(id: string): LogSource | undefined;
  saveLogSource(s: LogSource): LogSource;
  deleteLogSource(id: string): boolean;
  listKnownErrors(workspaceId: string): KnownLogError[];
  getKnownError(workspaceId: string, fingerprint: string): KnownLogError | undefined;
  /** Past LOG_LIMITS.knownPerWorkspace, the least recently seen undecided errors are dropped. */
  saveKnownError(k: KnownLogError): KnownLogError;
  deleteKnownError(workspaceId: string, fingerprint: string): boolean;
}

/**
 * Script suites (existing test code in any language, run on demand or on a
 * schedule) and their runs. A database adapter keys both by (tenant,
 * workspace); run logs over the inline tail live in files or object storage.
 */
export interface ScriptStore {
  /** All suites, or one workspace's (oldest first). */
  listSuites(workspaceId?: string): ScriptSuite[];
  getSuite(id: string): ScriptSuite | undefined;
  saveSuite(s: ScriptSuite): ScriptSuite;
  /** Also drops the suite's runs. */
  deleteSuite(id: string): boolean;
  saveScriptRun(r: ScriptRun): ScriptRun;
  getScriptRun(id: string): ScriptRun | undefined;
  /** Newest first. */
  listScriptRuns(q: { workspaceId: string; suiteId?: string; limit?: number }): ScriptRun[];
}

/**
 * Team defect style per workspace (learned profile) and drafts waiting for
 * review. A database adapter keys both by (tenant, workspace).
 */
export interface DefectStyleStore {
  getDefectStyle(workspaceId: string): DefectStyleProfile | undefined;
  saveDefectStyle(p: DefectStyleProfile): DefectStyleProfile;
  deleteDefectStyle(workspaceId: string): boolean;
  getDefectDraft(id: string): DefectDraft | undefined;
  /** Keeps the newest MAX_DRAFTS_PER_WORKSPACE drafts per workspace. */
  saveDefectDraft(d: DefectDraft): DefectDraft;
  /** Newest first. */
  listDefectDrafts(workspaceId: string, limit?: number): DefectDraft[];
}

/** Exception handling settings per workspace (rules, built-in choices). A database adapter keys them by (tenant, workspace). */
export interface ExceptionStore {
  getExceptionPolicy(workspaceId: string): ExceptionPolicy | undefined;
  saveExceptionPolicy(workspaceId: string, p: ExceptionPolicy): ExceptionPolicy;
}

/** Tables of test data per workspace. A database adapter keys them by (tenant, workspace). */
export interface DataSetStore {
  /** By name. */
  listDataSets(workspaceId: string): DataSet[];
  getDataSet(id: string): DataSet | undefined;
  saveDataSet(d: DataSet): DataSet;
  deleteDataSet(id: string): boolean;
}

/** Environment profiles (dev, staging, production) per workspace. */
export interface EnvironmentStore {
  listEnvironments(workspaceId: string): Environment[];
  getEnvironment(id: string): Environment | undefined;
  saveEnvironment(e: Environment): Environment;
  deleteEnvironment(id: string): boolean;
}

export interface TestStore {
  listTests(projectId?: string): TestCase[];
  getTest(id: string): TestCase | undefined;
  saveTest(t: TestCase): TestCase;
  deleteTest(id: string): boolean;
  cloneTest(id: string): TestCase | undefined;
  saveExecution(e: Execution): void;
  listExecutions(testId: string): Execution[];
  getExecution(id: string): Execution | undefined;
}

/**
 * Users, workspaces, memberships, comments and the activity trail. A store
 * instance holds one tenant's data, so none of these take a tenant argument;
 * a shared database adapter binds tenant_id when it is constructed.
 */
export interface TeamStore {
  listUsers(): User[];
  getUser(id: string): User | undefined;
  findUserByEmail(email: string): User | undefined;
  /** Matches User.subject or any of User.identities. */
  findUserBySubject(subject: string): User | undefined;
  saveUser(u: User): User;

  getCredential(userId: string): Credential | undefined;
  saveCredential(c: Credential): void;

  saveToken(t: AuthToken): void;
  findToken(tokenHash: string): AuthToken | undefined;
  listTokens(userId: string): AuthToken[];
  deleteToken(id: string): boolean;

  saveInvite(i: Invite): void;
  takeInvite(codeHash: string): Invite | undefined;

  listWorkspaces(): Workspace[];
  getWorkspace(id: string): Workspace | undefined;
  saveWorkspace(w: Workspace): Workspace;
  /** Also removes the workspace's memberships and comments. Tests are deleted by the caller. */
  deleteWorkspace(id: string): boolean;

  listMembers(workspaceId: string): Membership[];
  listMemberships(userId: string): Membership[];
  getMembership(workspaceId: string, userId: string): Membership | undefined;
  saveMembership(m: Membership): void;
  removeMembership(workspaceId: string, userId: string): boolean;

  listComments(testId: string): Comment[];
  getComment(id: string): Comment | undefined;
  saveComment(c: Comment): Comment;
  deleteComment(id: string): boolean;

  appendActivity(e: ActivityEvent): void;
  /** Newest first. */
  listActivity(q: ActivityQuery): ActivityEvent[];
}

/**
 * Run history for the dashboard (studio runs and uploaded CI results). Every
 * record carries its workspaceId; queries are always for one workspace.
 */
export interface RunHistoryStore {
  saveRun(r: RunRecord): void;
  getRun(id: string): RunRecord | undefined;
  /** Newest first. */
  listRuns(q: RunQuery): RunRecord[];
  /** Records a reviewer's decision on a heal, wherever that heal appears in history. */
  setHealOutcome(runId: string, healId: string, status: HealOutcome, by: string, at: number): boolean;
  /** Moves a test's history along with it (share → move). */
  moveRuns(testId: string, fromWorkspace: string, toWorkspace: string): number;
  /** Drops a workspace's history (workspace deleted). */
  deleteRuns(workspaceId: string): number;
  getBatch(id: string): RunBatch | undefined;
  saveBatch(b: RunBatch): void;
  /** Optional: a number that changes whenever run history changes, so the dashboard can cache. */
  readonly runsVersion?: number;
  /** Newest first. */
  listBatches(workspaceId: string, limit?: number): RunBatch[];
}

/**
 * Alert integrations (Slack, Teams, Jira, webhooks) per workspace, their small
 * state (cool-downs, Jira issue per test) and a delivery log.
 */
export interface IntegrationStore {
  listIntegrations(workspaceId?: string): Integration[];
  getIntegration(id: string): Integration | undefined;
  saveIntegration(i: Integration): Integration;
  /** Also drops its state and delivery log. */
  deleteIntegration(id: string): boolean;
  getAlertState(integrationId: string, key: string): AlertState | undefined;
  /** undefined removes the entry. */
  setAlertState(integrationId: string, key: string, v: AlertState | undefined): void;
  appendDelivery(d: Delivery): void;
  /** Newest first. */
  listDeliveries(integrationId: string, limit?: number): Delivery[];
}

/**
 * QA planner: source documents, custom domain knowledge packs and test plans,
 * each owned by one workspace. A database adapter keeps document text in
 * object storage and the rest in tables keyed by (tenant, workspace).
 */
export interface PlannerStore {
  listDocs(workspaceId: string): SourceDoc[];
  getDoc(id: string): SourceDoc | undefined;
  saveDoc(d: SourceDoc): SourceDoc;
  deleteDoc(id: string): boolean;
  listDomainPacks(workspaceId: string): DomainPack[];
  getDomainPack(id: string): DomainPack | undefined;
  saveDomainPack(p: DomainPack): DomainPack;
  deleteDomainPack(id: string): boolean;
  /** Newest first. */
  listPlans(workspaceId: string): TestPlan[];
  getPlan(id: string): TestPlan | undefined;
  savePlan(p: TestPlan): TestPlan;
  deletePlan(id: string): boolean;
}

export interface Db {
  tests: Record<string, TestCase>;
  executions: Record<string, Execution>;
  users: Record<string, User>;
  credentials: Record<string, Credential>;
  tokens: Record<string, AuthToken>;
  invites: Record<string, Invite>;
  workspaces: Record<string, Workspace>;
  /** key: `${workspaceId}/${userId}` */
  memberships: Record<string, Membership>;
  comments: Record<string, Comment>;
  activity: ActivityEvent[];
  runs: Record<string, RunRecord>;
  batches: Record<string, RunBatch>;
  integrations: Record<string, Integration>;
  /** key: `${integrationId}|${stateKey}` */
  alertState: Record<string, AlertState>;
  deliveries: Delivery[];
  environments: Record<string, Environment>;
  dataSets: Record<string, DataSet>;
  planDocs: Record<string, SourceDoc>;
  domainPacks: Record<string, DomainPack>;
  plans: Record<string, TestPlan>;
  /** key: workspaceId */
  exceptionPolicies: Record<string, ExceptionPolicy>;
  logSources: Record<string, LogSource>;
  /** key: `${workspaceId}|${fingerprint}` */
  knownErrors: Record<string, KnownLogError>;
  suites: Record<string, ScriptSuite>;
  scriptRuns: Record<string, ScriptRun>;
  /** key: workspaceId */
  defectStyles: Record<string, DefectStyleProfile>;
  defectDrafts: Record<string, DefectDraft>;
  monitors: Record<string, Monitor>;
  monitorRuns: Record<string, MonitorRun>;
  monitorLocations: Record<string, MonitorLocation>;
  /** key: workspaceId */
  workspaceAi: Record<string, WorkspaceAi>;
  /** Company MCP servers connected to workspaces. */
  mcpServers: Record<string, McpServer>;
  workspaceJudging: Record<string, WorkspaceJudging>;
  agentTargets: Record<string, AgentTarget>;
  agentSuites: Record<string, AgentSuite>;
  agentRuns: Record<string, AgentRun>;
  /** key: workspaceId */
  readinessTemplates: Record<string, ReadinessTemplate>;
  releases: Record<string, Release>;
  /** key: workspaceId, oldest first */
  audit: Record<string, AuditEntry[]>;
  digestSchedules: Record<string, DigestSchedule>;
  shareLinks: Record<string, ShareLink>;
  /** key: workspaceId */
  workspaceFeatures: Record<string, WorkspaceFeatures>;
  /** key: testId */
  remembered: Record<string, RememberedSecrets>;
  siteChecks: Record<string, SiteCheck>;
  siteWatches: Record<string, SiteWatch>;
}

/** Collections that are lists, or lists per workspace; the rest are records by key. */
type ListCollection = 'activity' | 'deliveries' | 'audit';
/** Every collection a MemoryStore holds. Studio runs (executions) are kept by each store its own way. */
export type Collection = Exclude<keyof Db, 'executions'>;
type RecordCollection = Exclude<Collection, ListCollection>;
type ReadonlyDb = { readonly [K in RecordCollection]: Readonly<Db[K]> } & Pick<Db, ListCollection | 'executions'>;
export const auditKey = (e: Pick<AuditEntry, 'workspaceId' | 'seq'>) => `${e.workspaceId}|${e.seq}`;

export const JSON_FILE = 'db.json';

export const emptyDb = (): Db => ({ tests: {}, executions: {}, users: {}, credentials: {}, tokens: {}, invites: {}, workspaces: {}, memberships: {}, comments: {}, activity: [], runs: {}, batches: {}, integrations: {}, alertState: {}, deliveries: [], environments: {}, dataSets: {}, planDocs: {}, domainPacks: {}, plans: {}, exceptionPolicies: {}, suites: {}, scriptRuns: {}, defectStyles: {}, defectDrafts: {}, logSources: {}, knownErrors: {}, monitors: {}, monitorRuns: {}, monitorLocations: {}, workspaceAi: {}, workspaceJudging: {}, agentTargets: {}, agentSuites: {}, agentRuns: {}, readinessTemplates: {}, releases: {}, audit: {}, digestSchedules: {}, shareLinks: {}, workspaceFeatures: {}, mcpServers: {}, remembered: {}, siteChecks: {}, siteWatches: {} });

/** Oldest activity is dropped past this many events (the JSON file is not an archive; a database adapter keeps everything). */
export const MAX_ACTIVITY_EVENTS = 20_000;
/** Oldest run records are dropped past this many (per store, i.e. per tenant). */
export const MAX_RUN_RECORDS = 50_000;
/** Script runs kept per suite (oldest dropped first). */
export const MAX_SCRIPT_RUNS_PER_SUITE = 200;
/** Delivery log entries kept per integration. */
export const MAX_DELIVERIES_PER_INTEGRATION = 50;

export interface JsonFileStoreOptions {
  /** Encrypts db.json at rest when set. null/undefined = plaintext (opt-out). */
  keys?: KeyProvider | null;
  /** Key scope, i.e. the tenant this store holds data for. Local installs use "default". */
  scope?: string;
  /** Studio runs kept in full, newest first; the last run of every test is always kept. Default DEFAULT_KEEP_EXECUTIONS; Infinity keeps all. */
  keepExecutions?: number;
  /** Called with the ids of runs that were cleaned up (their screenshots can go too). */
  onExecutionsRemoved?: (ids: string[]) => void;
}

/** Studio runs kept in full (every step, log line and screenshot). Run history (MAX_RUN_RECORDS) is kept separately. */
export const DEFAULT_KEEP_EXECUTIONS = 5000;
/** After a failed save, how long until the next try. */
const SAVE_RETRY_MS = 10_000;

/**
 * The studio's data held in memory, and every query over it. Subclasses decide
 * how it reaches the disk: JsonFileStore rewrites one file, SqliteStore writes
 * the records that changed. Every change goes through put(), drop() or, for the
 * lists, changed(); `db` is read-only to the compiler so none can be forgotten.
 * Studio runs with all their steps are the bulk of the data, so where those
 * live is up to the subclass too.
 */
export abstract class MemoryStore implements Store {
  protected db: ReadonlyDb = emptyDb();
  private timer?: NodeJS.Timeout;
  private runCount?: number;
  private lastWriteMs = 0;
  /** Why the last save failed; undefined while saving works. The changes stay in memory and are tried again. */
  saveError?: string;
  /** True when the data on disk is (or, after the first write, will be) encrypted. */
  abstract readonly encrypted: boolean;

  /** Writes everything that changed since the last time. Throws when it cannot, and keeps the changes. */
  protected abstract write(): void;
  /** One record was set, or removed when there is no value. */
  protected abstract changed(collection: Collection, key: string, value?: unknown): void;
  /** Everything in the store, to move it to another kind of store. */
  abstract snapshot(): Db;

  abstract saveExecution(e: Execution): void;
  abstract listExecutions(testId: string): Execution[];
  abstract getExecution(id: string): Execution | undefined;

  protected put<C extends RecordCollection>(collection: C, key: string, value: Db[C][string]) {
    (this.db[collection] as Record<string, Db[C][string]>)[key] = value;
    this.changed(collection, key, value);
  }
  protected drop(collection: RecordCollection, key: string) {
    delete (this.db[collection] as Record<string, unknown>)[key];
    this.changed(collection, key);
  }

  /** Tests saved before steps were checked on input may hold steps that crash readers: repairs them, and says how many. */
  protected repairTests(): number {
    let repaired = 0;
    for (const [id, t] of Object.entries(this.db.tests)) {
      if (!t || typeof t !== 'object') { this.drop('tests', id); repaired++; continue; }
      const n = repairStoredTest(t as unknown as Record<string, unknown>);
      if (n) { this.put('tests', id, t); repaired += n; }
    }
    return repaired;
  }

  private writeNow() {
    const t0 = performance.now();
    this.write();
    this.lastWriteMs = performance.now() - t0;
    if (this.saveError) { this.saveError = undefined; console.log('Saving works again.'); }
  }

  /** A save nobody waits for: when it fails (a full disk), the studio keeps running and tries again. */
  private writeOrRetry() {
    try { this.writeNow(); } catch (e) {
      if (!this.saveError) console.error(`The studio could not save its data, trying again every ${SAVE_RETRY_MS / 1000} s:`, (e as Error).message);
      this.saveError = (e as Error).message;
      this.timer = setTimeout(() => { this.timer = undefined; this.writeOrRetry(); }, SAVE_RETRY_MS);
    }
  }

  /**
   * Schedules a write. A throttle, not a debounce: a pending write is kept, so
   * changes made under constant load (autosave, CI uploads) still reach disk
   * within ~50 ms instead of waiting for a quiet moment that may never come.
   */
  protected flush() {
    if (this.timer) return;
    // A write blocks the event loop (JsonFileStore rewrites its whole file). Waiting 4x as long as
    // the last one took keeps writing under ~20% of the server's time as the data grows.
    this.timer = setTimeout(() => { this.timer = undefined; this.writeOrRetry(); }, Math.max(50, Math.min(5000, 4 * this.lastWriteMs)));
  }

  /** Write pending changes immediately (on shutdown). */
  flushNow() { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.writeNow(); } }

  /** Writes what is pending and lets go of the files. */
  close() { this.flushNow(); }

  listTests(projectId?: string) {
    return Object.values(this.db.tests).filter((t) => !projectId || t.projectId === projectId).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  getTest(id: string) { return this.db.tests[id]; }
  // updatedAt doubles as the optimistic-locking version, so it must change on every save, even twice in one millisecond.
  saveTest(t: TestCase) { t.updatedAt = Math.max(Date.now(), (this.db.tests[t.id]?.updatedAt ?? 0) + 1); this.put('tests', t.id, t); this.flush(); return t; }
  deleteTest(id: string) {
    const had = !!this.db.tests[id];
    this.drop('tests', id);
    this.drop('remembered', id);
    for (const [k, c] of Object.entries(this.db.comments)) if (c.testId === id) this.drop('comments', k);
    this.flush();
    return had;
  }
  cloneTest(id: string) {
    const t = this.getTest(id);
    if (!t) return undefined;
    const c: TestCase = JSON.parse(JSON.stringify(t));
    c.id = newId('test'); c.name = `${t.name} (copy)`; c.createdAt = Date.now();
    return this.saveTest(c);
  }
  // --- team ---------------------------------------------------------------------
  listUsers() { return Object.values(this.db.users).sort((a, b) => a.createdAt - b.createdAt); }
  getUser(id: string) { return this.db.users[id]; }
  findUserByEmail(email: string) { const e = email.trim().toLowerCase(); return Object.values(this.db.users).find((u) => u.email === e); }
  findUserBySubject(subject: string) { return Object.values(this.db.users).find((u) => u.subject === subject || !!u.identities?.includes(subject)); }
  saveUser(u: User) { this.put('users', u.id, u); this.flush(); return u; }

  getCredential(userId: string) { return this.db.credentials[userId]; }
  saveCredential(c: Credential) { this.put('credentials', c.userId, c); this.flush(); }

  saveToken(t: AuthToken) { this.put('tokens', t.id, t); this.flush(); }
  findToken(tokenHash: string) { return Object.values(this.db.tokens).find((t) => t.tokenHash === tokenHash); }
  listTokens(userId: string) { return Object.values(this.db.tokens).filter((t) => t.userId === userId).sort((a, b) => b.createdAt - a.createdAt); }
  deleteToken(id: string) { const had = !!this.db.tokens[id]; this.drop('tokens', id); this.flush(); return had; }

  saveInvite(i: Invite) { this.put('invites', i.codeHash, i); this.flush(); }
  takeInvite(codeHash: string) {
    const i = this.db.invites[codeHash];
    if (i) { this.drop('invites', codeHash); this.flush(); }
    return i;
  }

  listWorkspaces() { return Object.values(this.db.workspaces).sort((a, b) => a.createdAt - b.createdAt); }
  getWorkspace(id: string) { return this.db.workspaces[id]; }
  saveWorkspace(w: Workspace) { this.put('workspaces', w.id, w); this.flush(); return w; }
  deleteWorkspace(id: string) {
    const had = !!this.db.workspaces[id];
    this.drop('workspaces', id);
    for (const [k, m] of Object.entries(this.db.memberships)) if (m.workspaceId === id) this.drop('memberships', k);
    for (const [k, c] of Object.entries(this.db.comments)) if (c.workspaceId === id) this.drop('comments', k);
    this.deleteRuns(id);
    for (const i of this.listIntegrations(id)) this.deleteIntegration(i.id);
    for (const l of this.listLogSources(id)) this.drop('logSources', l.id);
    for (const k of Object.keys(this.db.knownErrors)) if (k.startsWith(id + '|')) this.drop('knownErrors', k);
    for (const e of this.listEnvironments(id)) this.drop('environments', e.id);
    for (const d of this.listDataSets(id)) this.drop('dataSets', d.id);
    for (const [k, r] of Object.entries(this.db.remembered)) if (r.workspaceId === id) this.drop('remembered', k);
    for (const [k, c] of Object.entries(this.db.siteChecks)) if (c.workspaceId === id) this.drop('siteChecks', k);
    for (const [k, w] of Object.entries(this.db.siteWatches)) if (w.workspaceId === id) this.drop('siteWatches', k);
    for (const d of this.listDocs(id)) this.drop('planDocs', d.id);
    for (const p of this.listDomainPacks(id)) this.drop('domainPacks', p.id);
    for (const p of this.listPlans(id)) this.drop('plans', p.id);
    this.drop('exceptionPolicies', id);
    this.drop('workspaceAi', id);
    for (const s of this.listMcpServers(id)) this.drop('mcpServers', s.id);
    this.drop('workspaceJudging', id);
    this.drop('workspaceFeatures', id);
    for (const s of this.listSuites(id)) this.deleteSuite(s.id);
    for (const m of this.listMonitors(id)) this.deleteMonitor(m.id);
    for (const l of this.listMonitorLocations(id)) this.drop('monitorLocations', l.id);
    for (const x of this.listAgentSuites(id)) this.deleteAgentSuite(x.id);
    for (const x of this.listAgentTargets(id)) this.drop('agentTargets', x.id);
    for (const [k, r] of Object.entries(this.db.agentRuns)) if (r.workspaceId === id) this.drop('agentRuns', k);
    this.drop('readinessTemplates', id);
    for (const [k, r] of Object.entries(this.db.releases)) if (r.workspaceId === id) this.drop('releases', k);
    for (const e of this.db.audit[id] ?? []) this.changed('audit', auditKey(e));
    delete this.db.audit[id];
    for (const [k, x] of Object.entries(this.db.digestSchedules)) if (x.workspaceId === id) this.drop('digestSchedules', k);
    for (const [k, x] of Object.entries(this.db.shareLinks)) if (x.workspaceId === id) this.drop('shareLinks', k);
    this.drop('defectStyles', id);
    for (const d of this.listDefectDrafts(id, Infinity)) this.drop('defectDrafts', d.id);
    this.flush();
    return had;
  }

  listMembers(workspaceId: string) { return Object.values(this.db.memberships).filter((m) => m.workspaceId === workspaceId).sort((a, b) => a.addedAt - b.addedAt); }
  listMemberships(userId: string) { return Object.values(this.db.memberships).filter((m) => m.userId === userId); }
  getMembership(workspaceId: string, userId: string) { return this.db.memberships[`${workspaceId}/${userId}`]; }
  saveMembership(m: Membership) { this.put('memberships', `${m.workspaceId}/${m.userId}`, m); this.flush(); }
  removeMembership(workspaceId: string, userId: string) {
    const k = `${workspaceId}/${userId}`;
    const had = !!this.db.memberships[k];
    this.drop('memberships', k);
    this.flush();
    return had;
  }

  listComments(testId: string) { return Object.values(this.db.comments).filter((c) => c.testId === testId).sort((a, b) => a.createdAt - b.createdAt); }
  getComment(id: string) { return this.db.comments[id]; }
  saveComment(c: Comment) { this.put('comments', c.id, c); this.flush(); return c; }
  deleteComment(id: string) { const had = !!this.db.comments[id]; this.drop('comments', id); this.flush(); return had; }

  appendActivity(e: ActivityEvent) {
    this.db.activity.push(e);
    this.changed('activity', e.id, e);
    if (this.db.activity.length > MAX_ACTIVITY_EVENTS) for (const old of this.db.activity.splice(0, this.db.activity.length - MAX_ACTIVITY_EVENTS)) this.changed('activity', old.id);
    this.flush();
  }
  listActivity(q: ActivityQuery) {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    const out: ActivityEvent[] = [];
    for (let i = this.db.activity.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.db.activity[i];
      if (q.workspaceId !== undefined && e.workspaceId !== q.workspaceId) continue;
      if (q.testId && e.testId !== q.testId) continue;
      if (q.before !== undefined && e.at >= q.before) continue;
      out.push(e);
    }
    return out;
  }

  // --- run history ------------------------------------------------------------------
  /** Bumped on every change to run history (lets readers cache what they computed from it). */
  runsVersion = 0;

  saveRun(r: RunRecord) {
    this.runsVersion++;
    const isNew = !this.db.runs[r.id];
    this.put('runs', r.id, r);
    if (isNew) this.runCount = (this.runCount ?? Object.keys(this.db.runs).length - 1) + 1;
    if (this.runCount! > MAX_RUN_RECORDS) {
      // Trim to 95% in one go, so the sort happens once per few thousand saves instead of on every save.
      const ids = Object.keys(this.db.runs);
      const keep = Math.floor(MAX_RUN_RECORDS * 0.95);
      const oldest = Object.values(this.db.runs).sort((a, b) => a.startedAt - b.startedAt).slice(0, Math.max(0, ids.length - keep));
      this.runCount = ids.length - oldest.length;
      for (const o of oldest) this.drop('runs', o.id);
    }
    this.flush();
  }
  getRun(id: string) { return this.db.runs[id]; }
  listRuns(q: RunQuery) {
    const limit = Math.min(Math.max(q.limit ?? 5000, 1), MAX_RUN_RECORDS);
    const name = q.name?.trim().toLowerCase();
    return Object.values(this.db.runs)
      .filter((r) => r.workspaceId === q.workspaceId && (q.since === undefined || r.startedAt >= q.since) && (!q.testId || r.testId === q.testId) && (!q.source || r.source === q.source) && (!q.browser || (r.browser ?? 'chromium') === q.browser)
        && (!q.outcome || r.outcome === q.outcome) && (!name || r.testName.toLowerCase().includes(name)) && (!q.after || newestFirst(q.after, { at: r.startedAt, id: r.id }) < 0))
      .sort((a, b) => newestFirst({ at: a.startedAt, id: a.id }, { at: b.startedAt, id: b.id }))
      .slice(0, limit);
  }
  setHealOutcome(runId: string, healId: string, status: HealOutcome, by: string, at: number) {
    const r = this.db.runs[runId];
    const h = r?.heals.find((x) => x.id === healId);
    if (!h) return false;
    h.status = status; h.decidedBy = by; h.decidedAt = at; delete h.auto;
    this.put('runs', runId, r);
    this.runsVersion++;
    this.flush();
    return true;
  }
  moveRuns(testId: string, fromWorkspace: string, toWorkspace: string) {
    let n = 0;
    for (const r of Object.values(this.db.runs)) if (r.testId === testId && r.workspaceId === fromWorkspace) { r.workspaceId = toWorkspace; this.put('runs', r.id, r); n++; }
    if (n) { this.runsVersion++; this.flush(); }
    return n;
  }
  deleteRuns(workspaceId: string) {
    let n = 0;
    for (const [k, r] of Object.entries(this.db.runs)) if (r.workspaceId === workspaceId) { this.drop('runs', k); n++; }
    for (const [k, b] of Object.entries(this.db.batches)) if (b.workspaceId === workspaceId) this.drop('batches', k);
    this.runsVersion++; this.runCount = undefined;
    this.flush();
    return n;
  }
  getBatch(id: string) { return this.db.batches[id]; }
  saveBatch(b: RunBatch) { this.put('batches', b.id, b); this.runsVersion++; this.flush(); }
  listBatches(workspaceId: string, limit = 50) {
    return Object.values(this.db.batches).filter((b) => b.workspaceId === workspaceId).sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  }

  // --- integrations ------------------------------------------------------------------
  listIntegrations(workspaceId?: string) {
    return Object.values(this.db.integrations).filter((i) => !workspaceId || i.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt);
  }
  getIntegration(id: string) { return this.db.integrations[id]; }
  saveIntegration(i: Integration) { this.put('integrations', i.id, i); this.flush(); return i; }
  deleteIntegration(id: string) {
    const had = !!this.db.integrations[id];
    this.drop('integrations', id);
    for (const k of Object.keys(this.db.alertState)) if (k.startsWith(id + '|')) this.drop('alertState', k);
    this.dropDeliveries((d) => d.integrationId === id);
    this.flush();
    return had;
  }
  getAlertState(integrationId: string, key: string) { return this.db.alertState[`${integrationId}|${key}`]; }
  setAlertState(integrationId: string, key: string, v: AlertState | undefined) {
    const k = `${integrationId}|${key}`;
    if (v) this.put('alertState', k, v); else this.drop('alertState', k);
    this.flush();
  }
  appendDelivery(d: Delivery) {
    this.db.deliveries.push(d);
    this.changed('deliveries', d.id, d);
    const mine = this.db.deliveries.filter((x) => x.integrationId === d.integrationId);
    if (mine.length > MAX_DELIVERIES_PER_INTEGRATION) {
      const drop = new Set(mine.slice(0, mine.length - MAX_DELIVERIES_PER_INTEGRATION));
      this.dropDeliveries((x) => drop.has(x));
    }
    this.flush();
  }
  private dropDeliveries(which: (d: Delivery) => boolean) {
    this.db.deliveries = this.db.deliveries.filter((d) => {
      if (!which(d)) return true;
      this.changed('deliveries', d.id);
      return false;
    });
  }
  listDeliveries(integrationId: string, limit = MAX_DELIVERIES_PER_INTEGRATION) {
    return this.db.deliveries.filter((d) => d.integrationId === integrationId).reverse().slice(0, limit);
  }

  // --- environments ------------------------------------------------------------------
  getRemembered(testId: string) { return this.db.remembered[testId]; }
  saveRemembered(r: RememberedSecrets) { this.put('remembered', r.testId, r); this.flush(); }
  deleteRemembered(testId: string) { const had = !!this.db.remembered[testId]; this.drop('remembered', testId); if (had) this.flush(); return had; }

  listSiteChecks(workspaceId?: string) { return Object.values(this.db.siteChecks).filter((c) => !workspaceId || c.workspaceId === workspaceId).sort((a, b) => b.startedAt - a.startedAt); }
  getSiteCheck(id: string) { return this.db.siteChecks[id]; }
  saveSiteCheck(c: SiteCheck) {
    this.put('siteChecks', c.id, c);
    const all = this.listSiteChecks(c.workspaceId);
    // A weekly check-up compares with the one before (so two are kept), however many others were made in between.
    const compared = new Set(this.listSiteWatches(c.workspaceId).flatMap((w) => all.filter((x) => x.url === w.url && comparable(x)).slice(0, 2).map((x) => x.id)));
    const old = all.slice(SITE_CHECK_LIMITS.kept).map((x) => x.id).filter((id) => !compared.has(id));
    for (const id of old) this.drop('siteChecks', id);
    this.flush();
    return old;
  }
  deleteSiteCheck(id: string) { const had = !!this.db.siteChecks[id]; this.drop('siteChecks', id); if (had) this.flush(); return had; }
  listSiteWatches(workspaceId?: string) { return Object.values(this.db.siteWatches).filter((w) => !workspaceId || w.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getSiteWatch(id: string) { return this.db.siteWatches[id]; }
  saveSiteWatch(w: SiteWatch) { this.put('siteWatches', w.id, w); this.flush(); }
  deleteSiteWatch(id: string) { const had = !!this.db.siteWatches[id]; this.drop('siteWatches', id); if (had) this.flush(); return had; }

  listDataSets(workspaceId: string) {
    return Object.values(this.db.dataSets).filter((d) => d.workspaceId === workspaceId).sort((a, b) => a.name.localeCompare(b.name));
  }
  getDataSet(id: string) { return this.db.dataSets[id]; }
  saveDataSet(d: DataSet) { this.put('dataSets', d.id, d); this.flush(); return d; }
  deleteDataSet(id: string) { const had = !!this.db.dataSets[id]; this.drop('dataSets', id); this.flush(); return had; }

  listEnvironments(workspaceId: string) {
    return Object.values(this.db.environments).filter((e) => e.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt);
  }
  getEnvironment(id: string) { return this.db.environments[id]; }
  saveEnvironment(e: Environment) { this.put('environments', e.id, e); this.flush(); return e; }
  deleteEnvironment(id: string) { const had = !!this.db.environments[id]; this.drop('environments', id); this.flush(); return had; }
  // --- QA planner ----------------------------------------------------------------------
  // --- exception handling ------------------------------------------------------------
  // --- workspace AI settings ---------------------------------------------------------
  listMcpServers(workspaceId?: string) { return Object.values(this.db.mcpServers).filter((s) => !workspaceId || s.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getMcpServer(id: string) { return this.db.mcpServers[id]; }
  saveMcpServer(s: McpServer) { this.put('mcpServers', s.id, s); this.flush(); return s; }
  deleteMcpServer(id: string) { const had = !!this.db.mcpServers[id]; this.drop('mcpServers', id); this.flush(); return had; }
  getWorkspaceFeatures(workspaceId: string) { return this.db.workspaceFeatures[workspaceId]; }
  saveWorkspaceFeatures(f: WorkspaceFeatures) { this.put('workspaceFeatures', f.workspaceId, f); this.flush(); return f; }

  getWorkspaceAi(workspaceId: string) { return this.db.workspaceAi[workspaceId]; }
  saveWorkspaceAi(a: WorkspaceAi) { this.put('workspaceAi', a.workspaceId, a); this.flush(); return a; }
  deleteWorkspaceAi(workspaceId: string) { const had = !!this.db.workspaceAi[workspaceId]; this.drop('workspaceAi', workspaceId); this.flush(); return had; }
  getWorkspaceJudging(workspaceId: string) { return this.db.workspaceJudging[workspaceId]; }
  saveWorkspaceJudging(j: WorkspaceJudging) { this.put('workspaceJudging', j.workspaceId, j); this.flush(); return j; }
  deleteWorkspaceJudging(workspaceId: string) { const had = !!this.db.workspaceJudging[workspaceId]; this.drop('workspaceJudging', workspaceId); this.flush(); return had; }

  getExceptionPolicy(workspaceId: string) { return this.db.exceptionPolicies[workspaceId]; }
  saveExceptionPolicy(workspaceId: string, p: ExceptionPolicy) { this.put('exceptionPolicies', workspaceId, p); this.flush(); return p; }

  // --- server logs ---------------------------------------------------------------------
  listLogSources(workspaceId?: string) {
    return Object.values(this.db.logSources).filter((l) => !workspaceId || l.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt);
  }
  getLogSource(id: string) { return this.db.logSources[id]; }
  saveLogSource(l: LogSource) { this.put('logSources', l.id, l); this.flush(); return l; }
  deleteLogSource(id: string) { const had = !!this.db.logSources[id]; this.drop('logSources', id); this.flush(); return had; }
  listKnownErrors(workspaceId: string) {
    return Object.values(this.db.knownErrors).filter((k) => k.workspaceId === workspaceId).sort((a, b) => b.lastSeen - a.lastSeen);
  }
  getKnownError(workspaceId: string, fingerprint: string) { return this.db.knownErrors[`${workspaceId}|${fingerprint}`]; }
  saveKnownError(k: KnownLogError) {
    this.put('knownErrors', `${k.workspaceId}|${k.fingerprint}`, k);
    const mine = this.listKnownErrors(k.workspaceId);
    if (mine.length > LOG_LIMITS.knownPerWorkspace) {
      const drop = mine.filter((x) => !x.decision && x.fingerprint !== k.fingerprint).reverse().slice(0, mine.length - LOG_LIMITS.knownPerWorkspace);
      for (const x of drop) this.drop('knownErrors', `${x.workspaceId}|${x.fingerprint}`);
    }
    this.flush();
    return k;
  }
  deleteKnownError(workspaceId: string, fingerprint: string) {
    const key = `${workspaceId}|${fingerprint}`;
    const had = !!this.db.knownErrors[key]; this.drop('knownErrors', key); this.flush(); return had;
  }

  // --- team defect style ----------------------------------------------------------------
  getDefectStyle(workspaceId: string) { return this.db.defectStyles[workspaceId]; }
  saveDefectStyle(p: DefectStyleProfile) { this.put('defectStyles', p.workspaceId, p); this.flush(); return p; }
  deleteDefectStyle(workspaceId: string) { const had = !!this.db.defectStyles[workspaceId]; this.drop('defectStyles', workspaceId); this.flush(); return had; }
  getDefectDraft(id: string) { return this.db.defectDrafts[id]; }
  saveDefectDraft(d: DefectDraft) {
    this.put('defectDrafts', d.id, d);
    const mine = this.listDefectDrafts(d.workspaceId, Infinity);
    for (const old of mine.slice(MAX_DRAFTS_PER_WORKSPACE)) this.drop('defectDrafts', old.id);
    this.flush();
    return d;
  }
  listDefectDrafts(workspaceId: string, limit = 50) {
    return Object.values(this.db.defectDrafts).filter((d) => d.workspaceId === workspaceId).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  listDocs(workspaceId: string) { return Object.values(this.db.planDocs).filter((d) => d.workspaceId === workspaceId).sort((a, b) => b.createdAt - a.createdAt); }
  getDoc(id: string) { return this.db.planDocs[id]; }
  saveDoc(d: SourceDoc) { d.updatedAt = Date.now(); this.put('planDocs', d.id, d); this.flush(); return d; }
  deleteDoc(id: string) { const had = !!this.db.planDocs[id]; this.drop('planDocs', id); this.flush(); return had; }
  listDomainPacks(workspaceId: string) { return Object.values(this.db.domainPacks).filter((p) => p.workspaceId === workspaceId).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)); }
  getDomainPack(id: string) { return this.db.domainPacks[id]; }
  saveDomainPack(p: DomainPack) { this.put('domainPacks', p.id, p); this.flush(); return p; }
  deleteDomainPack(id: string) { const had = !!this.db.domainPacks[id]; this.drop('domainPacks', id); this.flush(); return had; }
  listPlans(workspaceId: string) { return Object.values(this.db.plans).filter((p) => p.workspaceId === workspaceId).sort((a, b) => b.createdAt - a.createdAt); }
  getPlan(id: string) { return this.db.plans[id]; }
  savePlan(p: TestPlan) { p.updatedAt = Date.now(); this.put('plans', p.id, p); this.flush(); return p; }
  deletePlan(id: string) { const had = !!this.db.plans[id]; this.drop('plans', id); this.flush(); return had; }

  listSuites(workspaceId?: string) { return Object.values(this.db.suites).filter((s) => !workspaceId || s.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getSuite(id: string) { return this.db.suites[id]; }
  saveSuite(s: ScriptSuite) { this.put('suites', s.id, s); this.flush(); return s; }
  deleteSuite(id: string) {
    const had = !!this.db.suites[id];
    this.drop('suites', id);
    for (const [k, r] of Object.entries(this.db.scriptRuns)) if (r.suiteId === id) this.drop('scriptRuns', k);
    this.flush();
    return had;
  }
  saveScriptRun(r: ScriptRun) {
    const isNew = !this.db.scriptRuns[r.id];
    this.put('scriptRuns', r.id, r);
    if (isNew) {
      const mine = Object.values(this.db.scriptRuns).filter((x) => x.suiteId === r.suiteId);
      if (mine.length > MAX_SCRIPT_RUNS_PER_SUITE) {
        mine.sort((a, b) => a.queuedAt - b.queuedAt);
        for (const old of mine.slice(0, mine.length - MAX_SCRIPT_RUNS_PER_SUITE)) this.drop('scriptRuns', old.id);
      }
    }
    this.flush();
    return r;
  }
  getScriptRun(id: string) { return this.db.scriptRuns[id]; }
  listScriptRuns(q: { workspaceId: string; suiteId?: string; limit?: number }) {
    return Object.values(this.db.scriptRuns).filter((r) => r.workspaceId === q.workspaceId && (!q.suiteId || r.suiteId === q.suiteId))
      .sort((a, b) => b.queuedAt - a.queuedAt).slice(0, q.limit ?? 100);
  }

  listMonitors(workspaceId?: string) { return Object.values(this.db.monitors).filter((m) => !workspaceId || m.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getMonitor(id: string) { return this.db.monitors[id]; }
  saveMonitor(m: Monitor) { this.put('monitors', m.id, m); this.flush(); return m; }
  deleteMonitor(id: string) {
    const had = !!this.db.monitors[id];
    this.drop('monitors', id);
    for (const [k, r] of Object.entries(this.db.monitorRuns)) if (r.monitorId === id) this.drop('monitorRuns', k);
    this.flush();
    return had;
  }
  saveMonitorRun(r: MonitorRun) {
    const isNew = !this.db.monitorRuns[r.id];
    this.put('monitorRuns', r.id, r);
    if (isNew) {
      const mine = Object.values(this.db.monitorRuns).filter((x) => x.monitorId === r.monitorId);
      if (mine.length > MONITOR_LIMITS.runsPerMonitor) {
        mine.sort((a, b) => a.queuedAt - b.queuedAt);
        for (const old of mine.slice(0, mine.length - MONITOR_LIMITS.runsPerMonitor)) this.drop('monitorRuns', old.id);
      }
    }
    this.flush();
    return r;
  }
  getMonitorRun(id: string) { return this.db.monitorRuns[id]; }
  listMonitorRuns(q: { workspaceId: string; monitorId?: string; limit?: number }) {
    return Object.values(this.db.monitorRuns).filter((r) => r.workspaceId === q.workspaceId && (!q.monitorId || r.monitorId === q.monitorId))
      .sort((a, b) => b.queuedAt - a.queuedAt).slice(0, q.limit ?? 100);
  }
  listMonitorLocations(workspaceId?: string) { return Object.values(this.db.monitorLocations).filter((l) => !workspaceId || l.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getMonitorLocation(id: string) { return this.db.monitorLocations[id]; }
  findMonitorLocationByToken(tokenHash: string) { return Object.values(this.db.monitorLocations).find((l) => l.tokenHash === tokenHash); }
  saveMonitorLocation(l: MonitorLocation) { this.put('monitorLocations', l.id, l); this.flush(); return l; }
  deleteMonitorLocation(id: string) { const had = !!this.db.monitorLocations[id]; this.drop('monitorLocations', id); this.flush(); return had; }

  // --- AI agent testing -----------------------------------------------------------
  listAgentTargets(workspaceId?: string) { return Object.values(this.db.agentTargets).filter((t) => !workspaceId || t.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getAgentTarget(id: string) { return this.db.agentTargets[id]; }
  saveAgentTarget(t: AgentTarget) { this.put('agentTargets', t.id, t); this.flush(); return t; }
  deleteAgentTarget(id: string) { const had = !!this.db.agentTargets[id]; this.drop('agentTargets', id); this.flush(); return had; }
  listAgentSuites(workspaceId?: string) { return Object.values(this.db.agentSuites).filter((x) => !workspaceId || x.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getAgentSuite(id: string) { return this.db.agentSuites[id]; }
  saveAgentSuite(x: AgentSuite) { this.put('agentSuites', x.id, x); this.flush(); return x; }
  deleteAgentSuite(id: string) {
    const had = !!this.db.agentSuites[id];
    this.drop('agentSuites', id);
    for (const [k, r] of Object.entries(this.db.agentRuns)) if (r.suiteId === id) this.drop('agentRuns', k);
    this.flush();
    return had;
  }
  saveAgentRun(r: AgentRun) {
    const isNew = !this.db.agentRuns[r.id];
    this.put('agentRuns', r.id, r);
    if (isNew) {
      const mine = Object.values(this.db.agentRuns).filter((x) => x.suiteId === r.suiteId);
      if (mine.length > AGENT_LIMITS.runsPerSuite) {
        mine.sort((a, b) => a.startedAt - b.startedAt);
        for (const old of mine.slice(0, mine.length - AGENT_LIMITS.runsPerSuite)) this.drop('agentRuns', old.id);
      }
    }
    this.flush();
    return r;
  }
  getAgentRun(id: string) { return this.db.agentRuns[id]; }
  listAgentRuns(q: { workspaceId: string; suiteId?: string; limit?: number }) {
    return Object.values(this.db.agentRuns).filter((r) => r.workspaceId === q.workspaceId && (!q.suiteId || r.suiteId === q.suiteId))
      .sort((a, b) => b.startedAt - a.startedAt).slice(0, q.limit ?? 100);
  }

  getReadinessTemplate(workspaceId: string) { return this.db.readinessTemplates[workspaceId]; }
  saveReadinessTemplate(t: ReadinessTemplate) { this.put('readinessTemplates', t.workspaceId, t); this.flush(); return t; }
  listReleases(workspaceId: string) { return Object.values(this.db.releases).filter((r) => r.workspaceId === workspaceId).sort((a, b) => b.createdAt - a.createdAt); }
  getRelease(id: string) { return this.db.releases[id]; }
  saveRelease(r: Release) { this.put('releases', r.id, r); this.flush(); return r; }
  appendAudit(e: Omit<AuditEntry, 'seq' | 'prevHash' | 'hash'>) {
    const list = (this.db.audit[e.workspaceId] ??= []);
    const entry = chain(list[list.length - 1], e);
    list.push(entry);
    this.changed('audit', auditKey(entry), entry);
    // Oldest entries are dropped past the cap; the chain then starts from the first kept entry's prevHash.
    if (list.length > READINESS_LIMITS.auditPerWorkspace) for (const old of list.splice(0, list.length - READINESS_LIMITS.auditPerWorkspace)) this.changed('audit', auditKey(old));
    this.flush();
    return entry;
  }
  listDigestSchedules(workspaceId?: string) { return Object.values(this.db.digestSchedules).filter((x) => !workspaceId || x.workspaceId === workspaceId).sort((a, b) => a.createdAt - b.createdAt); }
  getDigestSchedule(id: string) { return this.db.digestSchedules[id]; }
  saveDigestSchedule(x: DigestSchedule) { this.put('digestSchedules', x.id, x); this.flush(); return x; }
  deleteDigestSchedule(id: string) { const had = !!this.db.digestSchedules[id]; this.drop('digestSchedules', id); this.flush(); return had; }
  listShareLinks(workspaceId: string) { return Object.values(this.db.shareLinks).filter((x) => x.workspaceId === workspaceId).sort((a, b) => b.createdAt - a.createdAt); }
  getShareLink(id: string) { return this.db.shareLinks[id]; }
  findShareLinkByHash(tokenHash: string) { return Object.values(this.db.shareLinks).find((x) => x.tokenHash === tokenHash); }
  saveShareLink(l: ShareLink) { this.put('shareLinks', l.id, l); this.flush(); return l; }
  listAudit(q: { workspaceId: string; targetId?: string; since?: number }) {
    return (this.db.audit[q.workspaceId] ?? []).filter((e) => (!q.targetId || e.targetId === q.targetId) && (!q.since || e.at >= q.since));
  }
}

/** Everything in one JSON file, rewritten on every save. Used where SQLite is not available, or with STORAGE=json. */
export class JsonFileStore extends MemoryStore {
  private file: string;
  private executionCount = 0;
  private keepExecutions: number;
  private onExecutionsRemoved?: (ids: string[]) => void;
  private keys?: KeyProvider;
  private scope: string;
  readonly encrypted: boolean;

  constructor(dir: string, opts: JsonFileStoreOptions = {}) {
    super();
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, JSON_FILE);
    this.keys = opts.keys ?? undefined;
    this.scope = opts.scope ?? 'default';
    this.encrypted = !!this.keys;
    this.keepExecutions = opts.keepExecutions ?? DEFAULT_KEEP_EXECUTIONS;
    this.onExecutionsRemoved = opts.onExecutionsRemoved;
    if (existsSync(this.file)) {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (isSealed(raw)) {
        if (!this.keys) throw new Error('db.json is encrypted but encryption at rest is turned off. Set DATA_KEY (or remove ENCRYPT_AT_REST=false).');
        this.db = { ...emptyDb(), ...JSON.parse(unseal(raw, this.keys, this.scope)) };
      } else {
        this.db = { ...emptyDb(), ...raw };
        if (this.keys) this.write(); // migrate an existing plaintext store on first start
      }
      const repaired = this.repairTests();
      this.executionCount = Object.keys(this.db.executions).length;
      if (this.trimExecutions() || repaired) this.flush();
    }
  }

  private serialize(): string {
    // Pretty-printed only when people may read the file; ciphertext gains nothing from it.
    if (!this.keys) return JSON.stringify(this.db, null, 2);
    // `data` is base64, which JSON never escapes: adding it as is saves a scan of the whole file.
    const { data, ...head } = seal(JSON.stringify(this.db), this.keys, this.scope);
    return `${JSON.stringify(head).slice(0, -1)},"data":"${data}"}`;
  }

  protected write() {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, this.serialize(), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* not supported on this filesystem */ }
    renameAtomic(tmp, this.file);
  }
  protected changed() { /* the whole file is written anyway */ }
  snapshot(): Db { return this.db as Db; }

  /** Writes a whole store into a folder that has no db.json, as SqliteStore.create does for its own file. */
  static create(dir: string, data: Db, opts: JsonFileStoreOptions = {}) {
    if (existsSync(path.join(dir, JSON_FILE))) throw new Error(`${path.join(dir, JSON_FILE)} exists already`);
    const s = new JsonFileStore(dir, { ...opts, keepExecutions: Infinity });
    s.db = data;
    s.write();
  }

  saveExecution(e: Execution) {
    if (!this.db.executions[e.id]) this.executionCount++;
    this.db.executions[e.id] = e;
    this.trimExecutions();
    this.flush();
  }
  /** Drops the oldest runs past the limit, to 95% of it in one go so the sort is rare. The last run of every test stays. */
  private trimExecutions(): number {
    if (this.executionCount <= this.keepExecutions) return 0;
    const newest = Object.values(this.db.executions).sort((a, b) => b.startedAt - a.startedAt);
    const seen = new Set<string>();
    const target = Math.floor(this.keepExecutions * 0.95);
    const removed: string[] = [];
    newest.forEach((e, i) => {
      const lastOfTest = !seen.has(e.testId) && !!this.db.tests[e.testId];
      seen.add(e.testId);
      if (i >= target && !lastOfTest) { delete this.db.executions[e.id]; removed.push(e.id); }
    });
    this.executionCount -= removed.length;
    if (removed.length) this.onExecutionsRemoved?.(removed);
    return removed.length;
  }
  listExecutions(testId: string) { return Object.values(this.db.executions).filter((e) => e.testId === testId).sort((a, b) => b.startedAt - a.startedAt); }
  getExecution(id: string) { return this.db.executions[id]; }
}

/**
 * rename() over an existing file. On Windows it can fail for a moment with
 * EPERM/EBUSY/EACCES while another process (antivirus, indexer, a reader)
 * has the target open; retry briefly before giving up.
 */
export function renameAtomic(from: string, to: string, attempts = process.platform === 'win32' ? 20 : 1) {
  for (let i = 1; ; i++) {
    try { renameSync(from, to); return; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * i);
    }
  }
}
