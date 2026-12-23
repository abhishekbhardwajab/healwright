import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describeAction, type Action, type BrowserChannel, BrowserName, type NetworkRule, type Execution, type HealProposal, type TestCase, type WebDriverTarget, BROWSER_NAMES } from '../model/actions.js';
import { createEngine } from '../replay/engines.js';
import { SecretVault } from '../recorder/secrets.js';
import { closeBrowser } from '../recorder/browser.js';
import type { AiModel } from '../ai/types.js';
import { applyHealProposal } from '../ai/edit.js';
import { selectAutoApplicable, type AutoHealPolicy } from '../ai/guard.js';
import { clusterFailures, triageExecution } from '../triage/classify.js';
import { decideRetry, retryDelayFor, type RetryOn } from '../triage/retry.js';
import { unproven } from './prove.js';
import type { CiMetadata, LoadedTest, RunReport, TestRunResult } from './types.js';
import type { A11yOptions } from '../a11y/types.js';
import { summarizeSuite } from '../a11y/report.js';
import { adviseReport } from '../a11y/advice.js';
import { blocking } from '../a11y/scan.js';
import { newSeed } from '../data/generators.js';
import { rowLabel, type DataRow } from '../data/rows.js';
import type { ResolvedEnvironment } from '../envs/types.js';
import { applyEnvironment } from '../envs/apply.js';
import { FlowError, resolveFlows, resolveRecoveryFlows, type FlowLookup } from '../flows/resolve.js';
import type { ExceptionPolicy } from '../exceptions/types.js';
import { SessionCache } from '../flows/sessions.js';
import { FileSnapshotStore, type SnapshotStore } from '../visual/store.js';
import { collectRunLogs, triageWithLogs, type ReadySource } from '../logs/collect.js';
import type { DecisionBook } from '../logs/book.js';
import type { McpStepRunner } from '../mcp/service.js';
import type { HttpClient } from '../integrations/http.js';

export interface RunOptions {
  /** Folder for screenshots and other per-run artifacts. */
  artifactsDir: string;
  tenant?: string;
  /** Replace the origin the tests were recorded on (e.g. http://localhost:3000) with this one. Wins over the environment's. */
  baseUrl?: string;
  /** Environment profile (--env): base URL, variables and secrets. */
  environment?: ResolvedEnvironment;
  workers?: number;
  /** Re-runs of a failed test. A test that passes on a re-run is reported as flaky. */
  retries?: number;
  /** Which failures get a re-run: transient (default: environment, slowness, element not found) or any. */
  retryOn?: RetryOn;
  /** Wait before a re-run, in ms; doubles on each further attempt (max 60 s). */
  retryDelayMs?: number;
  /** Re-attempts of a failing step inside one run, before the step counts as failed (engine default 1). */
  stepRetries?: number;
  /**
   * Quarantined tests: run (default) = run and report them, but their failures
   * do not fail the build; skip = do not run them; off = treat them like any test.
   */
  quarantine?: QuarantineMode;
  /** Per-test wall-clock limit. */
  testTimeoutMs?: number;
  stepTimeoutMs?: number;
  screenshots?: 'every-step' | 'on-failure' | 'off';
  variables?: Record<string, string>;
  /** Seed for generated data. Each test and attempt derives its own seed from it. Default: random. */
  seed?: string;
  /** Data rows for every test (--data-rows), replacing the tests' own rows. */
  dataRows?: DataRow[];
  /** off (default in CI) | suggest (heal the run, report the fix) | auto (also write safe fixes back to the test file). */
  aiHealing?: 'off' | 'suggest' | 'auto';
  ai?: AiModel;
  autoHeal?: AutoHealPolicy;
  /** Write fixes that pass the auto-heal gate back to single-test JSON files. */
  updateTests?: boolean;
  failOnFlaky?: boolean;
  /** WCAG checks during each replay. */
  accessibility?: A11yOptions;
  /** AI explanations for the top N accessibility violations of each test (needs `advisor`). */
  a11yAdvice?: number;
  /** Model used for accessibility advice; independent of AI healing. */
  advisor?: AiModel;
  /** Baselines for visual snapshot steps. */
  snapshots?: { store: SnapshotStore; missing: 'save' | 'fail'; update?: boolean };
  /** Run every test in each of these engines (default ["chromium"]). */
  browsers?: BrowserName[];
  /** Chromium runs use this installed Chrome / Edge release channel instead of Playwright's Chromium. */
  channel?: BrowserChannel;
  ci?: CiMetadata;
  /** Progress callback, e.g. for console output. */
  onResult?: (r: TestRunResult, index: number, total: number) => void;
  /** As onResult, with the position of the job in the suite. */
  onJob?: (r: TestRunResult, job: number) => void;
  onStart?: (t: LoadedTest, attempt: number, browser: BrowserName) => void;
  env?: NodeJS.ProcessEnv;
  /** Windows driver URL for desktop tests (default: the test's own, then WINDOWS_DRIVER_URL / APPIUM_URL). */
  windowsDriverUrl?: string;
  /**
   * Replay web tests over W3C WebDriver on this server (a grid, a driver, a
   * device cloud) instead of in Playwright. `url` may carry credentials.
   */
  webdriver?: WebDriverTarget & { url: string };
  /** Mobile web: run every web test on this device profile ("Pixel 7", "iPhone 15 landscape", "desktop"). */
  device?: string;
  /**
   * Where shared steps (flows) come from: by default the loaded tests marked
   * kind "flow". Tests exported from the studio also carry their flows' steps.
   */
  flows?: FlowLookup;
  /** Network rules for every test of the run (e.g. --block), after each test's own. */
  network?: NetworkRule[];
  /** Exception rules and built-in choices for the whole run (healwright.exceptions.json, level "workspace"). */
  exceptions?: ExceptionPolicy;
  /** false = no built-in exception handlers (--no-builtin-handlers). */
  builtinHandlers?: boolean;
  /** Server logs (healwright.logs.json): read after each attempt, placed by step, decisions applied. */
  logs?: { sources: ReadySource[]; book: DecisionBook; http: HttpClient; maxWaitMs?: number };
  /** Company MCP servers for MCP tool steps (healwright.mcp.json). */
  mcp?: McpStepRunner;
}

export type QuarantineMode = 'run' | 'skip' | 'off';
export const QUARANTINE_MODES: readonly QuarantineMode[] = ['run', 'skip', 'off'];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export { recordedOrigin, withBaseUrl } from '../envs/baseUrl.js';
import { withBaseUrl } from '../envs/baseUrl.js';

/** Secrets the tests need, read from the environment, so they are masked in logs and reports. */
export function vaultFor(tests: TestCase[], env: NodeJS.ProcessEnv): { vault: SecretVault; missing: string[] } {
  const vault = new SecretVault();
  const missing = new Set<string>();
  const need = (name: string) => {
    const v = env[name];
    if (v === undefined) missing.add(name);
    else vault.set(name, v);
  };
  const walk = (actions: Action[]): Action[] => actions.flatMap((a) => (a.type === 'useFlow' ? walk(a.steps ?? []) : [a]));
  for (const t of tests) for (const a of walk(t.actions)) {
    if (a.disabled) continue;
    if (a.type === 'fill' && a.secretVariable) need(a.secretVariable);
    // API steps name secrets inline: ${secret.API_TOKEN}
    if (a.type === 'api') for (const m of JSON.stringify(a.request).matchAll(/\$\{secret\.(\w+)\}/g)) need(m[1]);
    if (a.type === 'mcp') for (const m of (a.arguments ?? '').matchAll(/\$\{secret\.(\w+)\}/g)) need(m[1]);
  }
  return { vault, missing: [...missing].sort() };
}

function firstFailure(e: Execution): { error?: string; failedStep?: number } {
  const s = e.steps.find((x) => x.status === 'failed' && !x.continued);
  if (s) return { error: `Step ${s.index + 1}: ${(s.error ?? 'failed').split('\n')[0]}`, failedStep: s.index };
  const a = e.accessibility;
  if (a?.failed) {
    const n = blocking(a, a.failOn!).length;
    return { error: `Accessibility: ${n} rule(s) at or above "${a.failOn}" impact (${a.standardLabel})` };
  }
  const log = [...e.logs].reverse().find((l) => l.level === 'error');
  if (e.status === 'stopped') return { error: 'Timed out (test timeout reached)' };
  return { error: log?.message ?? `Execution ${e.status}` };
}

/**
 * One entry per data row for data-driven tests (or for every test, with
 * `rows`); tests without rows stay as they are.
 */
export function expandDataRows(tests: LoadedTest[], rows?: DataRow[]): LoadedTest[] {
  return tests.flatMap((item) => {
    const own = rows?.length ? rows : item.test.dataRows;
    if (!own?.length) return [item];
    const test = own === item.test.dataRows ? item.test : { ...item.test, dataRows: own };
    return own.map((_r, i) => ({ ...item, test, dataRow: i }));
  });
}

async function runOne(item: LoadedTest, browser: BrowserName, writeBack: boolean, o: Required<Pick<RunOptions, 'retries' | 'artifactsDir'>> & RunOptions, vault: SecretVault, sessions: SessionCache): Promise<TestRunResult> {
  let resolved: TestCase;
  try { resolved = resolveFlows(item.test, o.flows ?? (() => undefined)); }
  catch (e) {
    if (!(e instanceof FlowError)) throw e;
    return { testId: item.test.id, name: item.test.name, projectId: item.test.projectId, source: item.source, outcome: 'failed', durationMs: 0, stepNames: item.test.actions.map((a) => a.name || describeAction(a)), attempts: [], healedSteps: 0, healProposals: [], error: e.message, browser };
  }
  const inEnv = applyEnvironment(resolved, o.environment, o.variables);
  const test = o.baseUrl ? withBaseUrl(inEnv.test, o.baseUrl) : inEnv.test;
  const rowKey = item.dataRow !== undefined ? `#${item.dataRow + 1}` : '';
  const attempts: Execution[] = [];
  const started = Date.now();
  const stepNames = test.actions.map((a) => a.name || describeAction(a));
  let retryNote: string | undefined;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      const wait = retryDelayFor({ delayMs: o.retryDelayMs }, attempt);
      if (wait) await sleep(wait);
    }
    o.onStart?.(item, attempt, browser);
    const engine = createEngine(test, {
      browser,
      ...(browser === 'chromium' && o.channel ? { channel: o.channel } : {}),
      stepTimeoutMs: o.stepTimeoutMs,
      ...(o.stepRetries !== undefined ? { stepRetries: o.stepRetries } : {}),
      device: o.device,
      screenshots: o.screenshots ?? 'on-failure',
      variables: inEnv.variables,
      // Fresh data per test, row and attempt (a retry must not clash with what the failed attempt created), all derived from the run seed.
      seed: `${item.seed ?? o.seed}/${item.test.id}${rowKey}/${attempt}`,
      dataRow: item.dataRow,
      ...(o.network?.length ? { network: o.network } : {}),
      ...(o.builtinHandlers === false ? { builtinHandlers: false } : {}),
      ...(o.webdriver ? { engine: 'webdriver' as const, webdriver: { ...o.webdriver, url: undefined } } : {}),
      // The runner never lets the engine touch the saved test; write-back is handled below.
      aiHealing: o.ai ? (o.aiHealing === 'off' ? 'off' : 'suggest') : 'off',
      ...(o.accessibility && o.accessibility.mode !== 'off' ? { accessibility: o.accessibility } : {}),
    }, {
      artifactsDir: o.artifactsDir, vault, ai: o.aiHealing === 'off' ? undefined : o.ai, mcp: o.mcp,
      // Baselines are keyed by the original test id; a retry never rewrites a baseline it just wrote.
      snapshots: o.snapshots ? { ...o.snapshots, update: o.snapshots.update && attempt === 1, tenant: o.tenant ?? 'default', by: 'ci' } : undefined,
      desktop: { driverUrl: o.windowsDriverUrl },
      ...(o.webdriver ? { webdriverUrls: [o.webdriver.url] } : {}),
      env: o.env,
      sessions,
      probe: item.probe,
      exceptions: o.exceptions ? { ...o.exceptions, rules: resolveRecoveryFlows(o.exceptions.rules, o.flows ?? (() => undefined)) } : undefined,
    });
    const timer = o.testTimeoutMs ? setTimeout(() => engine.stop(), o.testTimeoutMs) : undefined;
    const ex = await engine.run();
    clearTimeout(timer);
    if (o.logs?.sources.length && (ex.status === 'passed' || ex.status === 'failed')) {
      try {
        const logs = await collectRunLogs(ex, o.logs.sources, { book: o.logs.book, http: o.logs.http, mask: (s) => vault.mask(s), maxWaitMs: o.logs.maxWaitMs });
        if (logs) {
          ex.serverLogs = logs;
          for (const s of logs.sources) if (!s.ok) ex.logs.push({ ts: Date.now(), level: 'warn', message: `Server logs: ${s.detail}` });
          if (ex.status === 'failed') ex.triage = triageWithLogs(ex.triage, logs, ex, stepNames);
        }
      } catch (e) { ex.logs.push({ ts: Date.now(), level: 'warn', message: `Server logs: ${(e as Error).message}` }); }
    }
    attempts.push(ex);
    if (ex.status === 'passed') break;
    const d = decideRetry(ex, attempt, { retries: o.retries, retryOn: o.retryOn, delayMs: o.retryDelayMs }, stepNames);
    ex.retry = { retried: d.retry, reason: d.reason };
    ex.logs.push({ ts: Date.now(), level: d.retry ? 'warn' : 'info', message: d.reason });
    if (!d.retry) {
      // Worth saying in the report only when a retry was possible but the policy declined it.
      if (o.retries > 0 && attempt <= o.retries) retryNote = d.reason;
      break;
    }
  }
  const last = attempts[attempts.length - 1];
  const outcome = last.status === 'passed' ? (attempts.length > 1 ? 'flaky' : 'passed') : 'failed';
  const healProposals: HealProposal[] = attempts.flatMap((e) => e.healProposals ?? []);
  const label = item.dataRow !== undefined ? rowLabel(test.dataRows![item.dataRow], item.dataRow) : undefined;
  const result: TestRunResult = {
    testId: item.test.id + rowKey,
    name: label ? `${item.test.name} [${label}]` : item.test.name,
    ...(label ? { dataRow: { index: item.dataRow!, label } } : {}),
    projectId: item.test.projectId,
    source: item.source,
    browser,
    ...(browser === 'chromium' && o.channel ? { channel: o.channel } : {}),
    outcome,
    durationMs: Date.now() - started,
    stepNames: test.actions.map((a) => (a.name || describeAction(a)) + (a.disabled ? ' (disabled)' : '')),
    attempts,
    healedSteps: last.steps.filter((s) => s.healed).length,
    healProposals,
    ...(last.device ? { device: last.device } : {}),
    ...(outcome === 'failed' ? firstFailure(last) : {}),
    ...(last.accessibility ? { accessibility: last.accessibility } : {}),
    ...(retryNote ? { retryNote } : {}),
    ...(item.test.quarantine && o.quarantine !== 'off' ? { quarantined: item.test.quarantine } : {}),
  };
  if (last.accessibility && o.advisor && o.a11yAdvice) {
    const { errors } = await adviseReport(o.advisor, last.accessibility, o.a11yAdvice);
    for (const e of errors.slice(0, 3)) last.logs.push({ ts: Date.now(), level: 'warn', message: `Accessibility advice skipped for ${e}` });
  }
  if (outcome !== 'passed') {
    const names = test.actions.map((a) => a.name || describeAction(a));
    const triage = triageWithLogs(triageExecution({ execution: last, outcome, earlier: attempts.slice(0, -1), stepNames: names }), last.serverLogs, last, names);
    if (triage) result.triage = triage;
  }

  // With several browsers only the first one writes fixes back, so two engines never race on one file.
  if (writeBack && o.updateTests && o.aiHealing === 'auto' && item.file && last.healProposals?.length) {
    // Same deterministic gate the studio's auto mode uses: flagged or low-confidence fixes stay for review.
    // Fixes inside shared steps belong to the flow's own file; they are reported, not written here.
    const safe = selectAutoApplicable(last.healProposals.filter((h) => !h.flowId), o.autoHeal ?? { minConfidence: 0.85, maxPerRun: 3 });
    let cur = item.test; // write against the original (un-rebased) test so recorded URLs stay as they were
    for (const p of safe) {
      try { cur = applyHealProposal(cur, p); p.status = 'accepted'; } catch { /* step no longer exists */ }
    }
    if (cur !== item.test) {
      writeFileSync(item.file, JSON.stringify({ ...cur, updatedAt: Date.now() }, null, 2) + '\n');
      result.updatedFile = item.file;
    }
  }
  return result;
}

/** Runs tests headlessly with a small worker pool and returns the report model. */
export async function runSuite(loaded: LoadedTest[], opts: RunOptions): Promise<RunReport> {
  const env = opts.env ?? process.env;
  const o = { retries: 0, workers: 1, aiHealing: 'off' as const, retryOn: 'transient' as RetryOn, quarantine: 'run' as QuarantineMode, ...opts, seed: opts.seed || newSeed() };
  let tests = expandDataRows(loaded, o.dataRows);
  mkdirSync(o.artifactsDir, { recursive: true });
  // Shared steps are not tests of their own: they run inside the tests that use them.
  const library = new Map(tests.filter((t) => t.test.kind === 'flow').map((t) => [t.test.id, t.test]));
  const flowLookup: FlowLookup = (id) => opts.flows?.(id) ?? library.get(id);
  tests = tests.filter((t) => t.test.kind !== 'flow');
  // Saved sign-ins are kept per browser engine.
  const sessionsByBrowser = new Map<BrowserName, SessionCache>();
  const sessionsFor = (b: BrowserName) => { let c = sessionsByBrowser.get(b); if (!c) sessionsByBrowser.set(b, c = new SessionCache()); return c; };
  const { vault } = vaultFor(tests.map((t) => { try { return resolveFlows(t.test, flowLookup); } catch { return t.test; } }), env);
  // Environment secrets (resolved from CI variables by the CLI) win over same-named process variables.
  for (const [k, v] of Object.entries(o.environment?.secrets ?? {})) vault.set(k, v);
  const browsers: BrowserName[] = o.browsers?.length ? [...new Set(o.browsers)] : ['chromium'];
  const startedAt = Date.now();
  // Test-major order: every browser of the first test, then the next test, so results group by test.
  // Native app tests (Appium) and desktop (Windows) tests have no browser engine, so they run once whatever --browser says.
  const jobs = tests.flatMap((t) => (t.test.platform === 'android' || t.test.platform === 'ios' || t.test.platform === 'windows' ? browsers.slice(0, 1) : browsers).map((b, k) => ({ t, b, writeBack: k === 0 })));
  const results: TestRunResult[] = new Array(jobs.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      const q = jobs[i].t.test.quarantine;
      if (q && o.quarantine === 'skip') {
        results[i] = skippedQuarantined(jobs[i].t, jobs[i].b);
        o.onResult?.(results[i], ++done, jobs.length);
        continue;
      }
      results[i] = await runOne(jobs[i].t, jobs[i].b, jobs[i].writeBack, { ...o, flows: flowLookup }, vault, jobs[i].t.probe ? new SessionCache() : sessionsFor(jobs[i].b));
      o.onJob?.(results[i], i);
      o.onResult?.(results[i], ++done, jobs.length);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.workers, jobs.length)) }, worker));
  } finally {
    await closeBrowser();
  }
  const count = (k: TestRunResult['outcome']) => results.filter((r) => r.outcome === k).length;
  return {
    tool: 'healwright',
    version: 1,
    tenant: o.tenant ?? 'default',
    startedAt,
    finishedAt: Date.now(),
    ci: o.ci ?? { provider: 'local' },
    options: {
      baseUrl: o.baseUrl ?? o.environment?.baseUrl, ...(o.environment ? { environment: o.environment.name } : {}),
      workers: o.workers, retries: o.retries, retryOn: o.retryOn, ...(o.retryDelayMs ? { retryDelayMs: o.retryDelayMs } : {}), ...(o.stepRetries !== undefined ? { stepRetries: o.stepRetries } : {}), quarantine: o.quarantine,
      aiHealing: o.aiHealing, failOnFlaky: !!o.failOnFlaky, seed: o.seed, browsers, ...(o.channel ? { channel: o.channel } : {}),
      ...(o.accessibility && o.accessibility.mode !== 'off' ? { accessibility: { mode: o.accessibility.mode ?? 'pages', standard: o.accessibility.standard ?? 'wcag22aa', ...(o.accessibility.failOn ? { failOn: o.accessibility.failOn } : {}), ...(o.accessibility.ignoreRules?.length ? { ignoreRules: o.accessibility.ignoreRules } : {}) } } : {}),
    },
    totals: {
      total: results.length, passed: count('passed'), failed: count('failed'), flaky: count('flaky'), skipped: count('skipped'),
      healedSteps: results.reduce((n, r) => n + r.healedSteps, 0),
      ...(results.some((r) => r.quarantined) ? { quarantined: results.filter((r) => r.quarantined).length } : {}),
    },
    ...(() => { const a = summarizeSuite(results.map((r) => ({ name: r.name, report: r.accessibility }))); return a ? { accessibility: a } : {}; })(),
    tests: results,
    triage: clusterFailures(results),
  };
}

/**
 * 0 = green, 1 = test failures (or flaky tests with --fail-on-flaky). Quarantined
 * tests never fail the build. Configuration errors exit 2 before a run.
 */
export function exitCodeFor(r: RunReport): 0 | 1 {
  const counts = r.tests.filter((t) => !t.quarantined);
  if (counts.some((t) => t.outcome === 'failed')) return 1;
  if (unproven(r).length) return 1;
  if (r.options.failOnFlaky && counts.some((t) => t.outcome === 'flaky')) return 1;
  return 0;
}

/** A quarantined test left out of the run (--quarantine skip). */
function skippedQuarantined(item: LoadedTest, browser: BrowserName): TestRunResult {
  const rowKey = item.dataRow !== undefined ? `#${item.dataRow + 1}` : '';
  return {
    testId: item.test.id + rowKey, name: item.test.name, projectId: item.test.projectId, source: item.source, browser,
    outcome: 'skipped', durationMs: 0, stepNames: item.test.actions.map((a) => a.name || describeAction(a)),
    attempts: [], healedSteps: 0, healProposals: [], quarantined: item.test.quarantine,
  };
}

/** Commit, branch and run link from the CI provider's environment. */
export function detectCi(env: NodeJS.ProcessEnv = process.env): CiMetadata {
  if (env.GITHUB_ACTIONS === 'true') {
    const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
    const pr = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? '')?.[1];
    return {
      provider: 'github-actions',
      commit: env.GITHUB_SHA,
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      pullRequest: pr,
      runId: env.GITHUB_RUN_ID,
      repository: env.GITHUB_REPOSITORY,
      runUrl: env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined,
    };
  }
  if (env.JENKINS_URL || env.JENKINS_HOME) {
    return {
      provider: 'jenkins',
      commit: env.GIT_COMMIT,
      branch: env.CHANGE_BRANCH || env.BRANCH_NAME || env.GIT_BRANCH,
      pullRequest: env.CHANGE_ID,
      runId: env.BUILD_NUMBER,
      runUrl: env.BUILD_URL,
      repository: env.GIT_URL,
    };
  }
  if (env.GITLAB_CI === 'true') {
    return {
      provider: 'gitlab',
      commit: env.CI_COMMIT_SHA,
      branch: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME,
      pullRequest: env.CI_MERGE_REQUEST_IID,
      runId: env.CI_PIPELINE_ID,
      runUrl: env.CI_PIPELINE_URL,
      repository: env.CI_PROJECT_PATH,
    };
  }
  if (env.CI) return { provider: 'ci', commit: env.GIT_COMMIT ?? env.COMMIT_SHA, branch: env.BRANCH_NAME };
  return { provider: 'local' };
}

/**
 * Copies the approved baselines of the given tests into `<outDir>/__snapshots__`,
 * the folder `healwright run` reads next to exported tests.
 */
export async function exportBaselines(tests: LoadedTest[], from: SnapshotStore, outDir: string, tenant: string): Promise<number> {
  const to = new FileSnapshotStore(path.join(outDir, '__snapshots__'), { tenantDirs: false });
  let n = 0;
  for (const { test } of tests) {
    for (const a of test.actions) {
      if (a.type !== 'snapshot') continue;
      for (const browser of BROWSER_NAMES) {
        const png = await from.get({ tenant, testId: test.id, actionId: a.id, browser });
        if (png) { await to.put({ tenant, testId: test.id, actionId: a.id, browser }, png, { by: 'export' }); n++; }
      }
    }
  }
  return n;
}

/** Writes JSON for each test of a source to a folder: what teams commit next to their code. */
export function exportTests(tests: LoadedTest[], outDir: string): string[] {
  mkdirSync(outDir, { recursive: true });
  const used = new Set<string>();
  return tests.map(({ test }) => {
    let slug = test.name.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'test';
    for (let n = 2; used.has(slug); n++) slug = `${slug.replace(/-\d+$/, '')}-${n}`;
    used.add(slug);
    const file = path.join(outDir, `${slug}.json`);
    // Record-time screenshots live in the studio's data folder and mean nothing elsewhere.
    const portable = structuredClone(test);
    for (const a of portable.actions) delete a.metadata.screenshot;
    writeFileSync(file, JSON.stringify(portable, null, 2) + '\n');
    return file;
  });
}
