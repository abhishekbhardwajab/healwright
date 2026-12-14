import type { Sealed } from '../store/crypto.js';

/**
 * Script suites: test code people already have, in any language or framework
 * (Selenium in Java/Python/JS/C#, Cypress, Playwright, WebdriverIO, pytest,
 * Robot Framework, a shell script...), run on the platform on demand or on a
 * schedule, with results stored in run history and sent where the team wants
 * them (Slack, Microsoft Teams, email, Google Chat, Discord, a webhook).
 *
 * Everything belongs to one workspace inside one tenant's store. The suite's
 * files live in a SuiteSourceStore (a folder per suite by default; object
 * storage in a hosted deployment) and every run gets a fresh copy, so one run
 * cannot leave anything behind for the next.
 */

/** Where the suite's code comes from. */
export type SuiteSource =
  /** An uploaded .zip or .tar.gz, unpacked into the suite's source store. */
  | { kind: 'upload'; fileName: string; files: number; bytes: number; uploadedAt: number; uploadedBy: string }
  /** A git repository, cloned (shallow) at the start of every run. */
  | { kind: 'git'; url: string; ref?: string; /** Run inside this folder of the repository. */ dir?: string }
  /** Nothing to fetch: the command is all there is (e.g. a published package, `npx some-cli`). */
  | { kind: 'none' };

/** Ready-made runtimes. The image is what the container executor runs the suite in. */
export interface RuntimePreset {
  id: string;
  label: string;
  /** Default container image (docker executor). */
  image: string;
  /** Suggested commands for the form; people change them freely. */
  setup?: string;
  command: string;
  results: string[];
  /** Frameworks this preset is the usual pick for (shown as hints). */
  frameworks: string[];
}

export interface SuiteSchedule {
  id: string;
  /** Five-field cron ("0 7 * * 1-5") or @hourly / @daily / @weekly / @monthly. */
  cron: string;
  /** IANA zone the cron is read in ("Europe/London"). Default UTC. */
  timezone: string;
  enabled: boolean;
  label?: string;
  /** Extra environment for runs started by this schedule (e.g. TARGET=staging). */
  env?: Record<string, string>;
  /** Next time it fires (ms). Kept up to date by the scheduler. */
  nextRunAt?: number;
  lastRunAt?: number;
  lastRunId?: string;
  /** Why the last fire did not start a run ("previous run still going"). */
  lastSkip?: { at: number; reason: string };
}

/** When a destination hears about a run. */
export type NotifyWhen = 'always' | 'failure' | 'change';
export const NOTIFY_WHEN: NotifyWhen[] = ['always', 'failure', 'change'];

export interface SuiteNotify {
  /** A workspace integration (Slack, Teams, email, ...). */
  integrationId: string;
  when: NotifyWhen;
}

export interface ScriptSuite {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  /** Framework label for people ("Selenium Java", "pytest"); not used to run. */
  framework?: string;
  runtime: string;
  /** Container image for the docker executor. Default: the runtime preset's. */
  image?: string;
  source: SuiteSource;
  /** Runs before the command in the same work folder (install dependencies). Its failure is an error, not a test failure. */
  setup?: string;
  /** The test command. Its exit code decides pass/fail when no result files are found. */
  command: string;
  /** Result files to read, relative to the work folder: JUnit XML, TRX or healwright results.json. Globs `*` and `**` allowed. */
  results: string[];
  /** Plain environment variables. */
  env: Record<string, string>;
  /** Secret environment variables, sealed with the tenant key; never returned by the API or written to logs. */
  secretEnv?: Sealed;
  /** What the UI shows for each secret ("••••3kXz"). */
  secretHints: Record<string, string>;
  /** Hand the run the address of this studio's WebDriver grid (and a short-lived token for it). */
  useGrid: boolean;
  timeoutMinutes: number;
  schedules: SuiteSchedule[];
  notify: SuiteNotify[];
  /** Turned off suites keep their history but neither run nor fire schedules. */
  enabled: boolean;
  /**
   * Whether people may run this suite's settings on files sent from their own
   * machine (`healwright run-scripts` from an IDE). Undefined means yes.
   */
  localRuns?: boolean;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
  lastRun?: { id: string; status: ScriptRunStatus; at: number; totals?: ScriptRunTotals };
}

export type PublicSuite = Omit<ScriptSuite, 'secretEnv'>;

export type ScriptRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'timeout' | 'cancelled';
export const FINISHED: ScriptRunStatus[] = ['passed', 'failed', 'error', 'timeout', 'cancelled'];
/** local: started by `healwright run-scripts` with files sent from someone's machine (an IDE). */
export type ScriptTrigger = 'manual' | 'schedule' | 'api' | 'local';

/** A run of files sent from someone's machine rather than the suite's own files. */
export interface LocalRunInfo {
  files: number;
  bytes: number;
  /** Where it came from, as the sender described it ("checkout-tests on feature/login"). */
  label?: string;
  /** Command and setup used instead of the suite's. */
  command?: string;
  setup?: string;
  /** The suite's secret variables were given to the run (only when an owner sent it). */
  secrets: boolean;
  /** Results go into run history (dashboard, flaky ranking). Off by default: work in progress. */
  history: boolean;
  /** Results go to the suite's destinations (Slack, Teams, email...). Off by default. */
  notify: boolean;
}

export interface ScriptRunTotals { total: number; passed: number; failed: number; skipped: number; flaky: number }

/** One test case read from the result files. */
export interface ScriptTestResult {
  /** Stable across runs: "<suite or class> › <name>". */
  id: string;
  name: string;
  /** Class, file or suite the case belongs to. */
  group?: string;
  outcome: 'passed' | 'failed' | 'skipped' | 'flaky';
  durationMs: number;
  /** Failure message, first lines only. */
  error?: string;
  /** Retries the framework reported (rerun plugins, Playwright retries). */
  attempts?: number;
}

export interface ScriptRun {
  id: string;
  suiteId: string;
  suiteName: string;
  workspaceId: string;
  trigger: ScriptTrigger;
  scheduleId?: string;
  /** Who pressed Run, or the suite owner for scheduled runs. */
  actorId: string;
  status: ScriptRunStatus;
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  /** Why it errored or was cancelled ("setup failed with exit code 1"). */
  reason?: string;
  /** Commit that ran, for git suites. */
  commit?: string;
  /** Set when the files came from someone's machine (trigger 'local'). */
  local?: LocalRunInfo;
  executor: string;
  totals?: ScriptRunTotals;
  tests: ScriptTestResult[];
  /** Result files that were read. */
  resultFiles: string[];
  /** Last part of the combined output (capped), secrets masked. */
  log: string;
  logTruncated?: boolean;
  /** The run-history batch these results went into (dashboard, flaky ranking, alerts). */
  batchId?: string;
  /** Destinations told about this run and how it went. */
  notified?: Array<{ integrationId: string; ok: boolean; detail?: string }>;
}

export class SuiteError extends Error {}

export const RUNTIMES: RuntimePreset[] = [
  {
    id: 'node', label: 'Node.js (Playwright, WebdriverIO, Jest, Mocha, Cypress)', image: 'node:22-bookworm',
    setup: 'npm ci', command: 'npx playwright test --reporter=junit', results: ['**/junit*.xml', 'test-results/**/*.xml'],
    frameworks: ['Playwright', 'WebdriverIO', 'Jest', 'Mocha', 'Selenium JS', 'Cypress'],
  },
  {
    id: 'python', label: 'Python (pytest, Selenium, Robot Framework)', image: 'python:3.12-slim',
    setup: 'pip install -r requirements.txt', command: 'python -m pytest --junitxml=results/junit.xml', results: ['results/*.xml'],
    frameworks: ['pytest', 'Selenium Python', 'Robot Framework', 'Behave'],
  },
  {
    id: 'java-maven', label: 'Java with Maven (Selenium, TestNG, JUnit, Cucumber)', image: 'maven:3.9-eclipse-temurin-21',
    command: 'mvn -B -q test', results: ['**/target/surefire-reports/*.xml'],
    frameworks: ['Selenium Java', 'TestNG', 'JUnit 5', 'Cucumber', 'Rest Assured'],
  },
  {
    id: 'java-gradle', label: 'Java with Gradle', image: 'gradle:8-jdk21',
    command: 'gradle test --no-daemon', results: ['**/build/test-results/**/*.xml'],
    frameworks: ['Selenium Java', 'JUnit 5', 'TestNG'],
  },
  {
    id: 'dotnet', label: '.NET (Selenium C#, NUnit, xUnit, MSTest)', image: 'mcr.microsoft.com/dotnet/sdk:8.0',
    command: 'dotnet test --logger "trx;LogFileName=results.trx" --results-directory results', results: ['results/*.trx'],
    frameworks: ['Selenium C#', 'NUnit', 'xUnit', 'MSTest', 'SpecFlow'],
  },
  {
    id: 'cypress', label: 'Cypress', image: 'cypress/included:latest',
    setup: 'npm ci', command: 'npx cypress run --reporter junit --reporter-options "mochaFile=results/junit-[hash].xml"', results: ['results/*.xml'],
    frameworks: ['Cypress'],
  },
  {
    id: 'shell', label: 'Any command (shell)', image: 'ubuntu:24.04',
    command: './run-tests.sh', results: ['**/*.xml'],
    frameworks: ['Anything that writes JUnit XML, or just an exit code'],
  },
];

export const runtimePreset = (id: string) => RUNTIMES.find((r) => r.id === id);
