import type { ConfigValue, FieldSpec } from '../integrations/types.js';
import type { HttpClient } from '../integrations/http.js';
import type { Sealed } from '../store/crypto.js';

/**
 * Server logs during runs.
 *
 * A workspace connects its logging and monitoring tools (Splunk, Grafana Loki,
 * Datadog, Elasticsearch / OpenSearch, or any JSON HTTP endpoint). After each
 * run, healwright asks every connected source for errors logged while the run
 * was going on, puts each one next to the step it happened during, and groups
 * repeats of the same error by a fingerprint.
 *
 * The team decides once what an error means (it is a known bug filed as a Jira
 * issue, it is noise to ignore, or it is expected and may pass through). The
 * next time the same error shows up, that decision is applied automatically and
 * shown on the run, where anyone can review or change it.
 *
 * Kept free of Playwright and of storage: the same code runs in the studio, the
 * CLI and a hosted, multi-tenant service. Sources and decisions are per
 * workspace; secrets are sealed with the tenant's data key.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export const LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error', 'fatal'];
export const levelRank = (l: LogLevel) => LOG_LEVELS.indexOf(l);

/** One log line, as a connector returns it. */
export interface LogEntry {
  /** Epoch ms. */
  ts: number;
  level: LogLevel;
  message: string;
  service?: string;
  host?: string;
  traceId?: string;
}

/** What a run asks a source for. */
export interface LogQuery {
  /** Epoch ms, inclusive. */
  from: number;
  to: number;
  /** The source's own query language: SPL, LogQL, Datadog search, Lucene… */
  query: string;
  /** Entries below this level are dropped. */
  minLevel: LogLevel;
  /** At most this many entries come back. */
  limit: number;
}

export interface LogTarget {
  config: Record<string, ConfigValue>;
  secrets: Record<string, string>;
}

/** A kind of logging tool. Register more with `startServer({ logs: { connectors } })`. */
export interface LogConnector {
  kind: string;
  label: string;
  description: string;
  fields: FieldSpec[];
  /** Shown under the query box. */
  queryHelp: string;
  queryPlaceholder: string;
  /** Throws LogSourceError with a message for the person setting it up. */
  validate(config: Record<string, ConfigValue>, secrets: Record<string, string>, http: HttpClient): void;
  search(q: LogQuery, target: LogTarget, http: HttpClient): Promise<LogEntry[]>;
}

export class LogSourceError extends Error {}

/** A connected logging tool of a workspace. */
export interface LogSource {
  id: string;
  workspaceId: string;
  /** Connector kind: splunk, loki, datadog, elastic, http. */
  kind: string;
  name: string;
  enabled: boolean;
  /** Non-secret settings (URL, index, data source UID…). */
  config: Record<string, ConfigValue>;
  /** Sealed with the tenant's data key; never returned by the API. */
  secrets?: Sealed;
  secretHints: Record<string, string>;
  /** Narrows what is read, e.g. `index=shop sourcetype=checkout` or `{app="shop"}`. */
  query: string;
  /** Default error. */
  minLevel: LogLevel;
  /** Only runs in these environments read this source (names, e.g. "staging"). Empty = every run. */
  environments: string[];
  /** Seconds read before the run started and after it ended (logs often arrive late). Default 5 and 30. */
  padBeforeSec: number;
  padAfterSec: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
  lastCheck?: { at: number; ok: boolean; detail: string };
}
export type PublicLogSource = Omit<LogSource, 'secrets'>;

/** What the team decided an error means. */
export type LogDecisionAction =
  /** A known bug: mention the Jira issue on every run that hits it; Jira alerts comment there instead of filing another. */
  | 'link'
  /** Noise: hide it from runs and never treat it as the cause of a failure. */
  | 'ignore'
  /** Expected: keep showing it, but it is not a problem and not the cause of a failure. */
  | 'pass';
export const LOG_DECISIONS: LogDecisionAction[] = ['link', 'ignore', 'pass'];

export type DecisionOrigin =
  /** Someone chose it on the Server logs page or on a run. */
  | 'manual'
  /** Learned: someone filed a bug report from a run that hit this error. */
  | 'bug-report'
  /** Learned: a Jira alert filed an issue for a failure whose only new server error was this one. */
  | 'jira-alert'
  /** From the CLI's healwright.logs.json `known` list. */
  | 'file';

export interface LogDecision {
  action: LogDecisionAction;
  issueKey?: string;
  issueUrl?: string;
  note?: string;
  by: string;
  at: number;
  origin: DecisionOrigin;
  /** Learned decisions start unreviewed; a person confirming (or choosing) one sets this. */
  reviewed: boolean;
}

/**
 * An error the workspace has seen, grouped by fingerprint. "Known errors" on
 * the Server logs page. A database adapter keys it by (tenant, workspace, fingerprint).
 */
export interface KnownLogError {
  workspaceId: string;
  fingerprint: string;
  /** The message with ids, numbers and times replaced: what the fingerprint is built from. */
  pattern: string;
  /** The latest real message (masked, clipped). */
  sample: string;
  service?: string;
  level: LogLevel;
  firstSeen: number;
  lastSeen: number;
  /** Runs it showed up in, by outcome of the run. */
  failedRuns: number;
  passedRuns: number;
  /** Tests it showed up in (most recent first, capped). */
  tests: Array<{ id: string; name: string }>;
  lastRunId?: string;
  decision?: LogDecision;
  /** Earlier decisions, newest first (capped), so an override can be traced. */
  history: LogDecision[];
}

/** What happened to one error in one run. */
export type FindingStatus =
  /** Nobody has decided about it yet. */
  | 'new'
  | 'linked'
  | 'ignored'
  | 'passed';

/** One distinct error a run hit. Repeats within a run are counted, not repeated. */
export interface LogFinding {
  fingerprint: string;
  ts: number;
  level: LogLevel;
  /** Masked and clipped. */
  message: string;
  service?: string;
  host?: string;
  traceId?: string;
  sourceId: string;
  sourceName: string;
  /** 0-based step it was logged during; absent = before the first or between steps. */
  step?: number;
  count: number;
  status: FindingStatus;
  issueKey?: string;
  issueUrl?: string;
  /** How the status was decided, when it was. */
  decidedBy?: DecisionOrigin;
  /** A learned decision nobody has confirmed yet. */
  needsReview?: boolean;
  /** Undecided, but looks like an error the team already decided about. */
  suggestion?: { action: LogDecisionAction; issueKey?: string; fingerprint: string; why: string };
}

/** Server logs of one run (Execution.serverLogs). */
export interface RunLogs {
  checkedAt: number;
  window: { from: number; to: number };
  sources: Array<{ id: string; name: string; kind: string; ok: boolean; entries: number; detail?: string }>;
  /** Errors worth a look, in time order. Ignored ones are left out and only counted. */
  findings: LogFinding[];
  ignored: number;
  /** More distinct errors than were kept. */
  truncated?: boolean;
}

/** Compact form kept in run history (RunRecord.logs), also what CI uploads carry. */
export interface RunLogsRecord {
  errors: Array<Pick<LogFinding, 'fingerprint' | 'status' | 'issueKey' | 'step' | 'service' | 'level' | 'count'> & { message: string }>;
  newErrors: number;
  ignored: number;
  /** Issue the failure is already tracked in, when a linked error happened at (or just before) the failing step. */
  knownIssue?: string;
}

export const LOG_LIMITS = {
  sourcesPerWorkspace: 10,
  /** Entries read from one source per run. */
  entriesPerSource: 500,
  /** Distinct errors kept per run. */
  findingsPerRun: 50,
  /** Errors kept per run in history. */
  errorsPerRecord: 10,
  /** Known errors per workspace; the least recently seen undecided ones go first. */
  knownPerWorkspace: 2000,
  messageChars: 1000,
  queryChars: 2000,
  /** One source query may take this long before the run is reported without it. */
  timeoutMs: 15_000,
  /** A source is read at most this far back (a stuck run must not ask for a day of logs). */
  maxWindowMs: 60 * 60_000,
} as const;
