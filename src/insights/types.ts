import type { CiMetadata } from '../ci/types.js';
import type { A11yImpact, A11yTotals } from '../a11y/types.js';
import type { TriageCategory } from '../triage/types.js';
import type { RunLogsRecord } from '../logs/findings.js';
import type { BrowserChannel, BrowserName } from '../model/actions.js';

/**
 * Run history: one record per test run, from the studio or from CI.
 *
 * This is what the flaky-test and AI-fix dashboard reads. Records are small and
 * self-contained (step names and heal outcomes are copied in), so history
 * survives later edits or deletion of the test, and a hosted adapter can store
 * them in one table keyed by (tenant_id, workspace_id, started_at).
 */

export type RunSource = 'studio' | 'ci';
export type RunOutcome = 'passed' | 'failed' | 'flaky';

export interface RunStepRecord {
  actionId: string;
  index: number;
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'pending' | 'running';
  durationMs?: number;
  /** Passed only thanks to a fallback or AI locator. */
  healed?: boolean;
  /** First line of the error, for failed steps. */
  error?: string;
  /** API steps: the response status. */
  httpStatus?: number;
  /** Visual snapshot steps: how the screenshot compared with the baseline. */
  visual?: StepVisualRecord;
  /** Failed, but an exception rule said to continue (does not fail the run). */
  continued?: boolean;
  /** Errors exception rules handled on this step (retries, continues). */
  exceptions?: number;
}

export interface StepVisualRecord {
  status: 'match' | 'changed' | 'new' | 'updated' | 'missing';
  browser?: string;
  diffRatio?: number;
  maxDiffRatio?: number;
  sizeChanged?: boolean;
  ai?: { verdict: 'noise' | 'change'; confidence: number };
  passedAsNoise?: boolean;
  approved?: boolean;
}

export type HealOutcome = 'pending' | 'accepted' | 'rejected';

export interface HealRecord {
  /** The HealProposal id. */
  id: string;
  actionId: string;
  stepIndex: number;
  stepName: string;
  source: 'fallback' | 'ai';
  status: HealOutcome;
  /** Applied without review (studio auto mode, or CI --update-tests). */
  auto?: boolean;
  confidence?: number;
  model?: string;
  /** The new primary locator, human readable ("role button \"Sign in\""). */
  locator?: string;
  riskFlags?: string[];
  decidedAt?: number;
  decidedBy?: string;
}

export interface RunRecord {
  /** Studio runs use the execution id; CI runs `${batchId}:${testId}`. */
  id: string;
  workspaceId: string;
  testId: string;
  testName: string;
  source: RunSource;
  outcome: RunOutcome;
  /** Engine the run used. Absent on older records and means Chromium. */
  browser?: BrowserName;
  /** Branded browser (Chrome, Edge…) a Chromium run used, and the browser's version. */
  channel?: BrowserChannel;
  browserVersion?: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  /** Attempts it took (whole-test retries, CI or studio). */
  attempts: number;
  /** Who started it (studio) or uploaded it (CI). */
  actorId?: string;
  /** The CI upload this run came from. */
  batchId?: string;
  ci?: CiMetadata;
  /** Environment profile the run used (e.g. "staging"). */
  environment?: string;
  error?: string;
  failedStep?: number;
  /** Failure triage verdict (failed and flaky runs). */
  triage?: { category: TriageCategory; headline: string; signature: string };
  steps: RunStepRecord[];
  heals: HealRecord[];
  /** Accessibility scan summary, when the run checked WCAG. */
  a11y?: RunA11yRecord;
  /** Emulated device (mobile web) or native platform + device the run used. */
  device?: string;
  /** The test was quarantined: its failure is kept in history but does not alert. */
  quarantined?: boolean;
  /** Server log errors seen during the run (src/logs). */
  logs?: RunLogsRecord;
}

/** Compact accessibility result kept in history (no HTML snippets). */
export interface RunA11yRecord {
  /** "WCAG 2.2 AA" */
  standard: string;
  pages: number;
  failed?: boolean;
  totals: A11yTotals;
  rules: Array<{ id: string; impact: A11yImpact; help: string; wcag: string[]; nodes: number }>;
}

/** One uploaded results.json. */
export interface RunBatch {
  id: string;
  workspaceId: string;
  uploadedAt: number;
  uploadedBy: string;
  startedAt: number;
  finishedAt: number;
  ci: CiMetadata;
  environment?: string;
  /** Engines the uploaded run covered (absent = chromium only). */
  browsers?: BrowserName[];
  totals: { total: number; passed: number; failed: number; flaky: number; healedSteps: number };
}

/** How a test did lately: its latest run, and up to 10 results, newest first. */
export interface TestStatus {
  last: Pick<RunRecord, 'id' | 'outcome' | 'startedAt' | 'source'>;
  recent: Array<Pick<RunRecord, 'id' | 'outcome' | 'startedAt'>>;
}

export interface RunCounts { total: number; passed: number; failed: number; flaky: number; ci: number }

export interface RunQuery {
  workspaceId: string;
  /** Only runs in this browser (absent browser on a record counts as chromium). */
  browser?: BrowserName;
  /** Only runs started at or after this time. */
  since?: number;
  testId?: string;
  source?: RunSource;
  outcome?: RunOutcome;
  /** Only runs whose test name contains this (any case). */
  name?: string;
  /** Only runs that come after this one in the list (the last one of the page before). */
  after?: { at: number; id: string };
  /** Newest first, at most this many. Default 5000. */
  limit?: number;
}
