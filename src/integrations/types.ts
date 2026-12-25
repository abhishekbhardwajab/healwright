import type { BrowserName } from '../model/actions.js';
import type { CiMetadata } from '../ci/types.js';
import type { RunBatch, RunOutcome, RunSource, StepVisualRecord } from '../insights/types.js';
import type { HttpClient } from './http.js';
import type { Sealed } from '../store/crypto.js';

/**
 * Alerts and integrations.
 *
 * A workspace owner connects targets (Slack, Microsoft Teams, Jira, a signed
 * webhook, or any provider registered later). When runs land in history, the
 * AlertService turns them into alerts, checks each integration's events,
 * filters and cool-down, and hands the alert to the integration's provider.
 *
 * Everything is per workspace, inside one tenant's store. Secrets (webhook
 * URLs, API tokens) are sealed separately with the tenant's data key and are
 * never returned by the API, written to logs or put in error messages.
 */

/** What an integration can be told about. */
export type AlertKind =
  /** A test failed and is not known to be flaky (a real failure). */
  | 'test.failed'
  /** A test passed only on retry, or failed but has been flip-flopping. */
  | 'test.flaky'
  /** A test that was alerted as failing passes again. */
  | 'test.recovered'
  /** AI or fallback fixes are waiting for someone to review them. */
  | 'heal.review'
  /** Fixes were applied without review (studio auto mode, CI --update-tests). */
  | 'heal.applied'
  /** One message per uploaded CI run, with totals. */
  | 'ci.summary'
  /** Visual snapshot steps whose screenshot no longer matches the approved baseline. */
  | 'visual.changed'
  /** A script suite (existing tests in any language) finished a run. */
  | 'suite.run'
  /** A synthetic monitor broke a threshold, could not run, or is healthy again. */
  | 'monitor.run'
  /** A scheduled stakeholder digest (executive, product, compliance, QA). */
  | 'report.digest'
  /** A weekly website check-up found something new, or the site is back. */
  | 'site.check';

export const ALERT_KINDS: AlertKind[] = ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'heal.applied', 'ci.summary', 'visual.changed', 'suite.run', 'monitor.run', 'report.digest', 'site.check'];
export const isAlertKind = (k: unknown): k is AlertKind => ALERT_KINDS.includes(k as AlertKind);

export const ALERT_LABELS: Record<AlertKind, string> = {
  'test.failed': 'Test failures',
  'test.flaky': 'Flaky tests',
  'test.recovered': 'Tests passing again',
  'heal.review': 'AI fixes to review',
  'heal.applied': 'AI fixes applied automatically',
  'ci.summary': 'CI run summary',
  'visual.changed': 'Visual changes',
  'suite.run': 'Script suite results',
  'monitor.run': 'Synthetic monitor results',
  'report.digest': 'Stakeholder digests (sent by digest schedules)',
  'site.check': 'Website check-ups (sent by weekly check-ups)',
};

export interface AlertTest {
  testId: string;
  testName: string;
  outcome: RunOutcome;
  /** Engine the run used; absent = Chromium. */
  browser?: BrowserName;
  runId: string;
  source: RunSource;
  attempts: number;
  durationMs: number;
  error?: string;
  failedStep?: { index: number; name: string; visual?: StepVisualRecord };
  /** Failure triage, e.g. "Product bug: Server error 500 on POST /api/orders". */
  cause?: string;
  /** A server error at the failing step the team already linked to this issue: Jira comments there instead of filing another. */
  knownIssue?: string;
  /** The first new server log error at the failing step, one line. */
  serverError?: string;
  /** For flaky alerts: why the test counts as flaky. */
  flaky?: { score: number; retryPasses: number; flips: number; recentRuns: number };
}

/** A snapshot step that no longer matches its baseline. */
export interface AlertVisual {
  testId: string;
  testName: string;
  runId: string;
  stepName: string;
  visual: StepVisualRecord;
}

export interface AlertHeal {
  testId: string;
  testName: string;
  runId: string;
  stepName: string;
  source: 'ai' | 'fallback';
  status: 'pending' | 'accepted' | 'rejected';
  confidence?: number;
  locator?: string;
  riskFlags?: string[];
}

export interface Alert {
  /** Unique per alert; sent as the delivery id. */
  id: string;
  kind: AlertKind;
  tenant: string;
  workspace: { id: string; name: string };
  at: number;
  /** One line, plain text. */
  title: string;
  source: RunSource;
  ci?: CiMetadata;
  tests: AlertTest[];
  heals: AlertHeal[];
  /** visual.changed only. */
  visuals?: AlertVisual[];
  /** ci.summary only. */
  totals?: RunBatch['totals'];
  /** suite.run only. */
  suite?: AlertSuiteRun;
  /** monitor.run only. */
  monitor?: AlertMonitorRun;
  /** report.digest only: the digest's sections as plain-text lines. */
  digest?: { audience: string; lines: string[] };
  /** site.check only: what changed, as plain-text lines. */
  site?: { url: string; lines: string[] };
  links: { dashboard?: string; run?: string; /** suite.run: the run in the studio. */ suiteRun?: string; /** monitor.run: the run in the studio. */ monitorRun?: string; /** report.digest: the full report (share link or studio page). site.check: the result. */ report?: string };
  /** Sent from "Send test message"; providers that create things (Jira) must not. */
  test?: boolean;
}

/** suite.run only: the script suite run being reported. */
export interface AlertSuiteRun {
  suiteId: string;
  suiteName: string;
  runId: string;
  status: 'passed' | 'failed' | 'error' | 'timeout' | 'cancelled';
  trigger: 'manual' | 'schedule' | 'api' | 'local';
  /** "Every weekday at 07:00", for scheduled runs. */
  schedule?: string;
  /** For runs of local files: where they came from ("checkout-tests on feature/login"). */
  localLabel?: string;
  framework?: string;
  durationMs: number;
  exitCode?: number | null;
  reason?: string;
  commit?: string;
  totals: { total: number; passed: number; failed: number; skipped: number; flaky: number };
  /** Failed tests, first ones only. */
  failures: Array<{ name: string; error?: string }>;
  /** Status changed from the previous run ("was passing"). */
  previous?: string;
}

/** monitor.run only: a synthetic monitor run, per location. */
export interface AlertMonitorRun {
  monitorId: string;
  monitorName: string;
  runId: string;
  status: 'passed' | 'failed' | 'error' | 'cancelled';
  trigger: 'manual' | 'schedule' | 'api';
  target: string;
  iterations: number;
  locations: Array<{ name: string; status: string; passed: number; count: number; loadP95?: number; finishP95?: number; reason?: string }>;
  /** Status of the run before ("was passing"). */
  previous?: string;
}

/** Per-integration conditions on top of its event list. */
export interface IntegrationFilters {
  /** Run sources to alert on. Default: CI only (studio runs are usually someone working on a test). */
  sources?: RunSource[];
  /** CI branches to alert on; `*` matches anything. Empty = every branch. Studio runs have no branch and always match. */
  branches?: string[];
}

export type ConfigValue = string | number | boolean;

export interface Integration {
  id: string;
  workspaceId: string;
  /** Provider id: "slack", "teams", "jira", "webhook", ... */
  kind: string;
  name: string;
  enabled: boolean;
  events: AlertKind[];
  filters: IntegrationFilters;
  /** The same test is not alerted again for the same event within this many minutes. 0 = always. */
  cooldownMinutes: number;
  /** Non-secret settings (Jira URL, project key, ...). */
  config: Record<string, ConfigValue>;
  /** Secret settings, sealed with the tenant's data key. Never leaves the server. */
  secrets?: Sealed;
  /** What the UI shows for each secret that is set, e.g. "hooks.slack.com/…3kXz". */
  secretHints: Record<string, string>;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
  lastDelivery?: { at: number; ok: boolean; kind: AlertKind; detail?: string };
}

/** What the API returns: the record without its sealed secrets. */
export type PublicIntegration = Omit<Integration, 'secrets'>;

export interface Delivery {
  id: string;
  integrationId: string;
  workspaceId: string;
  at: number;
  kind: AlertKind;
  ok: boolean;
  attempts: number;
  /** HTTP status of the last attempt, when there was one. */
  status?: number;
  /** Short, secret-free outcome ("PROJ-12 created", "HTTP 404 from hooks.slack.com"). */
  detail?: string;
  tests: number;
  test?: boolean;
}

/** Small per-integration memory: cool-downs, which tests are failing, Jira issue per test. */
export interface AlertState {
  at: number;
  issueKey?: string;
}

// --- providers --------------------------------------------------------------------------

export interface FieldSpec {
  key: string;
  label: string;
  /** Stored sealed, never returned. */
  secret?: boolean;
  required?: boolean;
  type?: 'text' | 'url' | 'select';
  options?: string[];
  default?: string;
  placeholder?: string;
  help?: string;
}

export interface DeliveryResult {
  ok: boolean;
  status?: number;
  detail?: string;
  /** Retry later (network error, 429, 5xx). */
  retryable?: boolean;
  retryAfterMs?: number;
}

export interface ProviderTarget {
  integration: PublicIntegration;
  config: Record<string, ConfigValue>;
  secrets: Record<string, string>;
}

export interface ProviderContext {
  http: HttpClient;
  /** This integration's state, e.g. the Jira issue filed for a test. */
  state: {
    get(key: string): AlertState | undefined;
    set(key: string, v: AlertState | undefined): void;
  };
  /** Tell healwright an issue was filed for this test, so server logs can learn which error it is about. */
  issueFiled?(t: AlertTest, issueKey: string, issueUrl?: string): void;
  /**
   * The workspace's learned defect style, when it has one and the team uses it
   * for alerts: the issue to file for a failing test, written the team's way.
   * Unset or undefined = the provider's own format.
   */
  styledIssue?(t: AlertTest): StyledIssue | undefined;
}

/** A defect written in the team's style (see src/defects). */
export interface StyledIssue {
  summary: string;
  description: string;
  fields: { issueType: string; priority?: string; severity?: string; labels: string[]; components: string[]; environment?: string };
  /** Jira field id for severity, when the team's project has one. */
  severityField?: string;
}

/**
 * A place alerts can go. Register more with `startServer({ integrations: { providers } })`.
 * A provider is stateless; anything it needs to remember goes through ctx.state.
 */
export interface IntegrationProvider {
  kind: string;
  label: string;
  description: string;
  fields: FieldSpec[];
  supportedEvents: AlertKind[];
  defaultEvents: AlertKind[];
  /** Throws IntegrationError with a message for the person setting it up. Secrets are already merged (old + new). */
  validate(config: Record<string, ConfigValue>, secrets: Record<string, string>, http: HttpClient): void;
  send(alert: Alert, target: ProviderTarget, ctx: ProviderContext): Promise<DeliveryResult>;
}

export class IntegrationError extends Error {}
