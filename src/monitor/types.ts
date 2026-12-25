import type { TestCase } from '../model/actions.js';

/**
 * Synthetic monitoring: one action (an HTTP ping, a page load, or a recorded
 * test) run N times, from one or more locations at the same time, with the
 * status, load time and finish time of every iteration and stats over them
 * (min, average, p50, p95, p99, max).
 *
 * Locations are the studio itself ("local") and regional runner agents
 * (`healwright agent`) that a workspace owner deploys wherever they want
 * measurements from: another cloud region, an office network, a customer's
 * data centre. Agents connect out to the studio (no inbound port), pick up
 * jobs, and report each iteration back, so one dashboard shows every region.
 *
 * Everything belongs to one workspace inside one tenant's store.
 */

/** What one iteration does. */
export type MonitorTarget =
  /**
   * An HTTP request (the "ping"). Load = time to first byte, finish = whole
   * response read. Also reports DNS, connect and TLS times.
   */
  | { kind: 'http'; url: string; method?: HttpMethod; headers?: Record<string, string>; body?: string; expectStatus?: number[]; expectText?: string; followRedirects?: boolean }
  /**
   * A page opened in a fresh browser context (cold cache, like a new visitor).
   * Load = the page's load event, finish = network quiet (or waitFor shown).
   */
  | { kind: 'page'; url: string; waitFor?: string; expectText?: string }
  /**
   * A recorded test from the workspace. Load = the step picked as the action
   * (default: the first page open), finish = the whole test.
   */
  | { kind: 'test'; testId: string; /** Step (0-based) whose duration counts as "load". */ actionStep?: number };

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
export const HTTP_METHODS: HttpMethod[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** How the N iterations are spread out. */
export interface MonitorLoad {
  /** Iterations per location. */
  iterations: number;
  /** Iterations in flight at once, per location. 1 = one after the other. */
  concurrency: number;
  /** Pause before each new iteration starts, ms (per worker). */
  intervalMs: number;
  /** One iteration may take this long before it counts as failed. */
  timeoutMs: number;
}

/** When a run counts as failed. Any unset threshold is not checked. */
export interface MonitorThresholds {
  /** p95 of load time must be at most this (ms). */
  loadP95Ms?: number;
  /** p95 of finish time must be at most this (ms). */
  finishP95Ms?: number;
  /** Share of iterations that may fail, 0-100. Default 0: every iteration must pass. */
  maxFailurePct?: number;
}

export interface MonitorSchedule {
  id: string;
  /** Five-field cron or @hourly / @daily (see src/scripts/cron.ts). */
  cron: string;
  timezone: string;
  enabled: boolean;
  nextRunAt?: number;
  lastRunAt?: number;
  lastRunId?: string;
  lastSkip?: { at: number; reason: string };
}

/** When a destination hears about a run. */
export type MonitorNotifyWhen = 'failure' | 'change' | 'always';
export const MONITOR_NOTIFY_WHEN: MonitorNotifyWhen[] = ['failure', 'change', 'always'];

export interface Monitor {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  target: MonitorTarget;
  load: MonitorLoad;
  thresholds: MonitorThresholds;
  /** Location ids: "local" (the studio) and/or agent locations of this workspace. */
  locations: string[];
  /** Environment profile for page and test targets (base URL, variables, secrets). */
  environmentId?: string;
  schedules: MonitorSchedule[];
  notify: Array<{ integrationId: string; when: MonitorNotifyWhen }>;
  enabled: boolean;
  /** Status of the last finished run (for "change" notifications and the list). */
  lastRun?: { id: string; status: MonitorRunStatus; at: number; summary?: Pick<MonitorStats, 'count' | 'failed'> & { loadP95?: number; finishP95?: number } };
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

/** A regional runner registered to a workspace. "local" is built in and never stored. */
export interface MonitorLocation {
  id: string;
  workspaceId: string;
  name: string;
  /** Free text shown next to the name: "eu-west-1", "Frankfurt office". */
  region?: string;
  /** sha256 (base64url) of the agent token; the token itself is shown once. */
  tokenHash: string;
  /** Last 4 characters, to tell tokens apart. */
  tokenHint: string;
  enabled: boolean;
  createdAt: number;
  createdBy: string;
  /** Filled in by the agent when it checks in. */
  agent?: { version?: string; hostname?: string; platform?: string; browser?: boolean; lastSeenAt: number; ip?: string; /** Iterations it runs at once at most (agent --max-concurrency). */ maxConcurrency?: number };
}

export type MonitorRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'cancelled';
export const MONITOR_FINISHED: MonitorRunStatus[] = ['passed', 'failed', 'error', 'cancelled'];

export type MonitorTrigger = 'manual' | 'schedule' | 'api';

/** One iteration's outcome. Times are ms. */
export interface MonitorIteration {
  i: number;
  ok: boolean;
  /** When it started (location's clock, corrected to the studio's). */
  startedAt: number;
  loadMs?: number;
  finishMs?: number;
  /** HTTP: status code; page: main document status. */
  status?: number;
  error?: string;
  /** Breakdown where known: dns, connect, tls, ttfb, domContentLoaded, firstContentfulPaint, transfer bytes. */
  timings?: Partial<Record<'dnsMs' | 'connectMs' | 'tlsMs' | 'ttfbMs' | 'domContentLoadedMs' | 'firstPaintMs' | 'bytes', number>>;
  /** Test targets: each step's duration (ms), by step index. */
  steps?: Array<{ index: number; durationMs?: number; status: string }>;
}

export interface Percentiles { min: number; avg: number; p50: number; p95: number; p99: number; max: number }

export interface MonitorStats {
  count: number;
  passed: number;
  failed: number;
  /** Percent of iterations that passed, 0-100. */
  successPct: number;
  /** Over passed iterations only (a failure's time says nothing about speed). */
  load?: Percentiles;
  finish?: Percentiles;
  /** Iterations per second while the location was running. */
  throughput?: number;
  /** Most common error messages. */
  errors?: Array<{ message: string; count: number }>;
  /** Test targets: per step stats over passed iterations. */
  steps?: Array<{ index: number; name?: string } & Percentiles>;
}

export type LocationRunStatus = 'pending' | 'running' | 'passed' | 'failed' | 'error' | 'cancelled';

export interface MonitorLocationRun {
  locationId: string;
  locationName: string;
  region?: string;
  status: LocationRunStatus;
  startedAt?: number;
  finishedAt?: number;
  /** Why it failed or could not run: "agent offline", thresholds that were broken. */
  reason?: string;
  /** Threshold checks that failed, in words. */
  breaches?: string[];
  iterations: MonitorIteration[];
  stats?: MonitorStats;
  /** Concurrency the location actually used, when its runner allows fewer at once than the monitor asked for. */
  concurrencyUsed?: number;
  /** Agent's clock minus the studio's, ms (corrected in iteration times). */
  clockSkewMs?: number;
}

export interface MonitorRun {
  id: string;
  monitorId: string;
  monitorName: string;
  workspaceId: string;
  trigger: MonitorTrigger;
  scheduleId?: string;
  actorId: string;
  status: MonitorRunStatus;
  queuedAt: number;
  /** All locations are told to begin at this time, so they run at the same moment. */
  startAt: number;
  startedAt?: number;
  finishedAt?: number;
  reason?: string;
  /** What ran (copied, so history stays readable after the monitor changes). */
  target: MonitorTarget;
  targetLabel: string;
  load: MonitorLoad;
  thresholds: MonitorThresholds;
  locations: MonitorLocationRun[];
  /** All locations together. */
  stats?: MonitorStats;
}

/** What an agent receives for one location of one run. */
export interface MonitorJob {
  jobId: string;
  runId: string;
  monitorName: string;
  /** Studio clock when the job was handed out; the agent works out its clock skew from it. */
  serverNow: number;
  /** Studio clock time to begin (all locations share it). */
  startAt: number;
  target: Exclude<MonitorTarget, { kind: 'test' }> | { kind: 'test'; test: TestCase; actionStep?: number; variables?: Record<string, string>; secrets?: Record<string, string>;
    /** Remembered passwords, each for its own sites. Only ever set for jobs the studio runs itself. */
    bound?: Record<string, { value: string; origins: string[] }> };
  load: MonitorLoad;
  /** Page targets with an environment: its base URL replaces the recorded origin, variables apply. */
  variables?: Record<string, string>;
}

export class MonitorError extends Error {}

/** Built-in location: the studio's own machine. */
export const LOCAL_LOCATION = 'local';

const envInt = (name: string, fallback: number, max: number) => {
  // Also read in the browser bundle's type imports: no process there.
  const n = Number(typeof process === 'undefined' ? undefined : process.env[name]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};

/**
 * Caps per monitor. Iterations and concurrency can be raised on the server
 * with MONITOR_MAX_ITERATIONS (up to 100000) and MONITOR_MAX_CONCURRENCY (up
 * to 200); each agent also has its own --max-concurrency.
 */
export const MONITOR_LIMITS = {
  iterations: envInt('MONITOR_MAX_ITERATIONS', 1000, 100_000),
  concurrency: envInt('MONITOR_MAX_CONCURRENCY', 20, 200),
  intervalMs: 60_000,
  timeoutMs: 120_000,
  locations: 20,
  monitorsPerWorkspace: 100,
  locationsPerWorkspace: 50,
  schedulesPerMonitor: 5,
  runsPerMonitor: 200,
};
