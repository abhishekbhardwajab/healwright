import { SIMILAR_AT, normalizeMessage, similarity } from './fingerprint.js';
import { LOG_LIMITS, type DecisionOrigin, type FindingStatus, type KnownLogError, type LogDecision, type LogDecisionAction, type LogFinding, type RunLogs, type RunLogsRecord } from './types.js';

/**
 * The team's decisions about errors ("known errors"), and how they are
 * applied to a run and learned from what people do. Storage-free: the studio
 * backs it with the workspace's store, the CLI with healwright.logs.json.
 */
export interface DecisionBook {
  get(fingerprint: string): KnownLogError | undefined;
  /** Every known error that has a decision (for "looks like" suggestions). */
  decided(): KnownLogError[];
  /** Text rules ("match" entries of healwright.logs.json), tried when the fingerprint is not known. */
  byText?(message: string, service?: string): KnownLogError | undefined;
}

export const statusOf = (a: LogDecisionAction): FindingStatus => (a === 'link' ? 'linked' : a === 'ignore' ? 'ignored' : 'passed');

/** Runs it must have shown up in, nearly always while the run passed, before "probably harmless" is suggested. */
export const HARMLESS_AFTER_RUNS = 5;
export const HARMLESS_SHARE = 0.8;

/** Sets each finding's status from the book: a decision applies as is; an undecided error may get a suggestion. */
export function applyDecisions(findings: LogFinding[], book: DecisionBook): void {
  const decided = book.decided();
  for (const f of findings) {
    const k = book.get(f.fingerprint);
    const d = k?.decision ?? book.byText?.(f.message, f.service)?.decision;
    if (d) {
      f.status = statusOf(d.action);
      if (d.issueKey) f.issueKey = d.issueKey;
      if (d.issueUrl) f.issueUrl = d.issueUrl;
      f.decidedBy = d.origin;
      if (!d.reviewed) f.needsReview = true;
      continue;
    }
    f.status = 'new';
    // Looks like an error the team already decided about (same service, nearly the same words).
    let best: { k: KnownLogError; s: number } | undefined;
    const pattern = k?.pattern ?? normalizeMessage(f.message);
    for (const o of decided) {
      if ((o.service ?? '') !== (f.service ?? '') || o.fingerprint === f.fingerprint) continue;
      const s = similarity(pattern, o.pattern);
      if (s >= SIMILAR_AT && (!best || s > best.s)) best = { k: o, s };
    }
    if (best) {
      const d2 = best.k.decision!;
      f.suggestion = { action: d2.action, ...(d2.issueKey ? { issueKey: d2.issueKey } : {}), fingerprint: best.k.fingerprint, why: `Looks like an error the team ${d2.action === 'link' ? `linked to ${d2.issueKey}` : d2.action === 'ignore' ? 'ignores' : 'lets pass'} (${Math.round(best.s * 100)}% the same words)` };
      continue;
    }
    if (k && k.passedRuns >= HARMLESS_AFTER_RUNS && k.passedRuns / Math.max(1, k.passedRuns + k.failedRuns) >= HARMLESS_SHARE) {
      f.suggestion = { action: 'pass', fingerprint: k.fingerprint, why: `Seen in ${k.passedRuns} runs that passed and ${k.failedRuns} that failed: probably harmless` };
    }
  }
}

/** Splits applied findings into what a run shows and how many were ignored. */
export function visible(findings: LogFinding[]): { shown: LogFinding[]; ignored: number } {
  const shown = findings.filter((f) => f.status !== 'ignored');
  return { shown, ignored: findings.length - shown.length };
}

/** History form of a run's logs: the errors that matter first, capped. */
export function logsRecord(l: RunLogs | undefined, failedStep?: number): RunLogsRecord | undefined {
  if (!l || (!l.findings.length && !l.ignored)) return undefined;
  const rank = (f: LogFinding) => (f.status === 'linked' ? 0 : f.status === 'new' ? 1 : 2) * 2 + (f.step === failedStep ? 0 : 1);
  const errors = [...l.findings].sort((a, b) => rank(a) - rank(b) || a.ts - b.ts).slice(0, LOG_LIMITS.errorsPerRecord).map((f) => ({
    fingerprint: f.fingerprint, status: f.status, level: f.level, count: f.count, message: f.message.slice(0, 300),
    ...(f.issueKey ? { issueKey: f.issueKey } : {}), ...(f.step !== undefined ? { step: f.step } : {}), ...(f.service ? { service: f.service } : {}),
  }));
  const known = failedStep === undefined ? undefined : knownIssueAt(l.findings, failedStep);
  return { errors, newErrors: l.findings.filter((f) => f.status === 'new').length, ignored: l.ignored, ...(known ? { knownIssue: known.issueKey } : {}) };
}

/** A linked error at the failing step (or, failing that, the step before it). */
export function knownIssueAt(findings: Array<Pick<LogFinding, 'status' | 'step' | 'issueKey' | 'issueUrl' | 'fingerprint'>>, failedStep: number) {
  const linked = findings.filter((f) => f.status === 'linked' && f.issueKey);
  return linked.find((f) => f.step === failedStep) ?? linked.find((f) => f.step === failedStep - 1);
}

/** Errors new to the team at the failing step: what a freshly filed bug is about. */
export function newAt(findings: Array<Pick<LogFinding, 'status' | 'step' | 'fingerprint'>>, failedStep: number | undefined) {
  const fresh = findings.filter((f) => f.status === 'new');
  const at = failedStep === undefined ? [] : fresh.filter((f) => f.step === failedStep || f.step === failedStep - 1);
  return at.length ? at : fresh.filter((f) => failedStep === undefined || f.step === undefined || f.step <= failedStep);
}

/** Records that an error showed up in a run (counts, sample, tests). Returns the updated entry. */
export function observe(cur: KnownLogError | undefined, f: Pick<LogFinding, 'fingerprint' | 'message' | 'service' | 'level'> & { pattern: string }, run: { workspaceId: string; runId: string; testId: string; testName: string; outcome: string; at: number }): KnownLogError {
  const k: KnownLogError = cur ? { ...cur, tests: [...cur.tests], history: [...cur.history] } : {
    workspaceId: run.workspaceId, fingerprint: f.fingerprint, pattern: f.pattern, sample: f.message, level: f.level,
    ...(f.service ? { service: f.service } : {}), firstSeen: run.at, lastSeen: run.at, failedRuns: 0, passedRuns: 0, tests: [], history: [],
  };
  if (k.lastRunId === run.runId) return k;
  k.lastSeen = Math.max(k.lastSeen, run.at);
  k.sample = f.message;
  k.level = f.level;
  k.lastRunId = run.runId;
  if (run.outcome === 'failed') k.failedRuns++; else k.passedRuns++;
  k.tests = [{ id: run.testId, name: run.testName }, ...k.tests.filter((t) => t.id !== run.testId)].slice(0, 20);
  return k;
}

/** Sets (or clears) a decision, keeping the previous one in the history. */
export function decide(cur: KnownLogError, d: Omit<LogDecision, 'at'> & { at?: number } | undefined): KnownLogError {
  const history = cur.decision ? [cur.decision, ...cur.history].slice(0, 10) : cur.history;
  const next: KnownLogError = { ...cur, history };
  if (d) next.decision = { ...d, at: d.at ?? Date.now() }; else delete next.decision;
  return next;
}

/** A learned link: only when nobody has decided about the error yet (a person's choice is never overwritten). */
export function learnLink(cur: KnownLogError, issueKey: string, issueUrl: string | undefined, by: string, origin: DecisionOrigin): KnownLogError | undefined {
  if (cur.decision) return undefined;
  return decide(cur, { action: 'link', issueKey, ...(issueUrl ? { issueUrl } : {}), by, origin, reviewed: false, note: origin === 'bug-report' ? 'Learned: a bug was filed from a run that hit this error' : 'Learned: a Jira alert filed an issue for a failure with this error' });
}

export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,49}-\d{1,9}$/;
