/** Run-side server-log types, free of node and storage imports (the model, the web UI and the extension read them). */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export const LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error', 'fatal'];
export const levelRank = (l: LogLevel) => LOG_LEVELS.indexOf(l);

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
