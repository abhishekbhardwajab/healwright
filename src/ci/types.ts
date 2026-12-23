import type { Triage, TriageCluster } from '../triage/types.js';
import type { BrowserChannel, BrowserName, Execution, HealProposal, TestCase, TestQuarantine } from '../model/actions.js';
import type { A11yImpact, A11yMode, A11yReport } from '../a11y/types.js';
import type { A11ySuiteSummary } from '../a11y/report.js';
import type { ReplayProbe } from '../bugscore/probe.js';
import type { Selection } from './impact.js';
import type { Proof } from './prove.js';
import type { A11yStandard } from '../a11y/standards.js';

/**
 * Result model for a headless (CI) run of saved tests.
 *
 * Every report format (JUnit, HTML, JSON, console, CI summary) is rendered from
 * this one object, and results.json is written verbatim so a hosted studio can
 * later ingest CI runs into its history (flaky-test and AI-fix dashboards).
 * It carries the tenant and project, so nothing here assumes a single user.
 */

export type TestOutcome = 'passed' | 'failed' | 'flaky' | 'skipped';

export interface CiMetadata {
  /** github-actions | jenkins | gitlab | ci (unknown provider) | local */
  provider: string;
  commit?: string;
  branch?: string;
  /** Pull/merge request number, when the run is for one. */
  pullRequest?: string;
  runId?: string;
  runUrl?: string;
  repository?: string;
}

export interface TestRunResult {
  testId: string;
  name: string;
  projectId: string;
  /** Where the test came from: a file path, "store:<dir>" or "server:<url>". */
  source: string;
  /** Engine this result is for. A test run in several browsers has one result per browser. Absent in older reports = chromium. */
  browser?: BrowserName;
  /** Branded browser a Chromium result ran in (--channel), e.g. "msedge". */
  channel?: BrowserChannel;
  outcome: TestOutcome;
  durationMs: number;
  /** Human description of each step ("Click button \"Login\""), for reports. */
  stepNames: string[];
  /** One execution per attempt; the last is the one that decided the outcome. */
  attempts: Execution[];
  /** Short failure reason for the deciding attempt. */
  error?: string;
  /** Step index (0-based) of the first failing step in the deciding attempt. */
  failedStep?: number;
  /** Steps that only passed because a fallback or AI locator was used. */
  healedSteps: number;
  /** Locator fixes found during the run, for review (and optional write-back). */
  healProposals: HealProposal[];
  /** Set when --update-tests wrote fixes back to the test file. */
  updatedFile?: string;
  /** WCAG results of the deciding attempt, when --a11y was on. */
  accessibility?: A11yReport;
  /** Data-driven runs: the row this result is for. testId is then `${id}#${row + 1}`. */
  dataRow?: { index: number; label: string };
  /** Why a failed or flaky test went wrong: category, evidence, owner and next step. */
  triage?: Triage;
  /** Emulated device (mobile web) or native platform + device of the deciding attempt. */
  device?: string;
  /** Retries were on but this failure was not re-run, and why (e.g. "Not retried: looks like a product bug…"). */
  retryNote?: string;
  /** The test is quarantined: its failure is reported but does not fail the build. */
  quarantined?: TestQuarantine;
}

export interface RunReport {
  tool: 'healwright';
  version: 1;
  /** Tenant the tests belong to. Local installs use "default". */
  tenant: string;
  startedAt: number;
  finishedAt: number;
  ci: CiMetadata;
  options: {
    baseUrl?: string;
    /** Environment profile name (--env). */
    environment?: string;
    workers: number;
    retries: number;
    /** Which failures were re-run: transient (default) or any. Absent in older reports = any. */
    retryOn?: 'any' | 'transient';
    /** Wait before a re-run (ms, doubling). */
    retryDelayMs?: number;
    /** Re-attempts of a failing step inside one run, when set (--step-retries). */
    stepRetries?: number;
    /** How quarantined tests were handled: run, skip or off. */
    quarantine?: 'run' | 'skip' | 'off';
    aiHealing: 'off' | 'suggest' | 'auto';
    failOnFlaky: boolean;
    accessibility?: { mode: A11yMode; standard: A11yStandard; failOn?: A11yImpact; ignoreRules?: string[] };
    /** Seed for generated test data; re-run with --seed to get the same values. */
    seed?: string;
    /** Engines every test ran in (absent in older reports = ["chromium"]). */
    browsers?: BrowserName[];
    /** --channel: Chromium runs used this installed Chrome / Edge. */
    channel?: BrowserChannel;
  };
  totals: { total: number; passed: number; failed: number; flaky: number; skipped: number; healedSteps: number; quarantined?: number };
  /** Suite-wide accessibility roll-up (rules across all tests), when --a11y was on. */
  accessibility?: A11ySuiteSummary;
  tests: TestRunResult[];
  /** Failing and flaky tests grouped by shared root cause, biggest first. */
  triage?: TriageCluster[];
  /** How the tests were picked from the changed files (--changed). */
  selection?: Selection;
  /** New and changed tests, run several times (--prove). */
  proof?: Proof;
}

export interface LoadedTest {
  test: TestCase;
  /** Human/path description of where it was loaded from. */
  source: string;
  /** Set for single-test JSON files, so healed locators can be written back. */
  file?: string;
  /** Data-driven runs: which of test.dataRows this entry runs (set by expandDataRows). */
  dataRow?: number;
  /** Watches this run from inside its browser (healwright bug-score). The run signs in for itself. */
  probe?: ReplayProbe;
  /** Data seed for this entry instead of the run's. */
  seed?: string;
}
