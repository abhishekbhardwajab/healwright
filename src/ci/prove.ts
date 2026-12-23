import type { BrowserContext, Page } from 'playwright';
import type { ReplayProbe } from '../bugscore/probe.js';
import { newSeed } from '../data/generators.js';
import { runSuite, type RunOptions } from './runner.js';
import type { LoadedTest, RunReport } from './types.js';

/**
 * Rerun new tests before they count: a new or changed test runs several times
 * on its pull request, half of them with a slower server, so an unstable test
 * is found by the person adding it and not by the next ten builds.
 */

export type ProofVerdict = 'stable' | 'unstable' | 'slow-server' | 'broken';

export interface ProofResult {
  testId: string;
  name: string;
  source: string;
  verdict: ProofVerdict;
  /** Runs at normal speed, and with the server slowed down. */
  runs: number;
  failed: number;
  slowRuns: number;
  slowFailed: number;
  /** Failure reasons, most frequent first. */
  errors: Array<{ message: string; count: number }>;
  quarantined?: boolean;
}

export interface Proof { runs: number; tests: ProofResult[]; /** New or changed tests that failed in the main run, so were not repeated. */ notProven: string[] }

/** Enough to know a test is unstable; more runs would only cost time. */
const ENOUGH_FAILURES = 3;

/** Delays what pages load from the server by 0.3 to 0.8 seconds. */
export class SlowServer implements ReplayProbe {
  async attach(ctx: BrowserContext): Promise<void> {
    await ctx.route('**/*', async (route, req) => {
      if (['xhr', 'fetch', 'document'].includes(req.resourceType())) await new Promise((r) => setTimeout(r, 300 + Math.random() * 500));
      await route.fallback().catch(() => { /* page closed meanwhile */ });
    });
  }
  async afterStep(_page: Page, _index: number): Promise<void> { /* only the network matters */ }
}

export interface ProveOptions {
  runs: number;
  /** Slow the server down in every second run (web tests in Playwright only). */
  slow: boolean;
  onRound?: (round: number, of: number, failed: string[]) => void;
}

/** Runs each test `runs` times. Tests run side by side, but one test never overlaps with itself, so it cannot clash with its own data. */
export async function proveTests(tests: LoadedTest[], run: RunOptions, o: ProveOptions): Promise<Proof> {
  const results = new Map(tests.map((t) => [t, { runs: 0, failed: 0, slowRuns: 0, slowFailed: 0, errors: new Map<string, number>() }]));
  for (let round = 1; round <= o.runs; round++) {
    const open = tests.filter((t) => { const r = results.get(t)!; return r.failed < ENOUGH_FAILURES && r.slowFailed < ENOUGH_FAILURES; });
    if (!open.length) break;
    const slowed = (t: LoadedTest) => o.slow && round % 2 === 0 && !run.webdriver && (t.test.platform ?? 'web') === 'web';
    // One suite per round: every run starts with a new browser, new sign-ins and new test data.
    const failures = new Map<LoadedTest, string>();
    const jobs = open.map((t) => ({ ...t, ...(slowed(t) ? { probe: new SlowServer() } : {}) }));
    const back = new Map(jobs.map((j, i) => [j.test, open[i]]));
    const report = await runSuite(jobs, {
      ...run, seed: newSeed(), retries: 0, aiHealing: 'off', ai: undefined, updateTests: false, advisor: undefined, a11yAdvice: 0, logs: undefined, quarantine: 'off',
      snapshots: run.snapshots ? { ...run.snapshots, update: false } : undefined, onResult: undefined, onStart: undefined,
    });
    for (const r of report.tests) if (r.outcome !== 'passed') for (const [test, t] of back) if ((r.testId === test.id || r.testId.startsWith(`${test.id}#`)) && r.source === t.source && !failures.has(t)) failures.set(t, r.error ?? 'failed');
    for (const t of open) {
      const r = results.get(t)!;
      const error = failures.get(t);
      if (slowed(t)) { r.slowRuns++; if (error) r.slowFailed++; } else { r.runs++; if (error) r.failed++; }
      if (error) r.errors.set(error, (r.errors.get(error) ?? 0) + 1);
    }
    o.onRound?.(round, o.runs, [...failures.keys()].map((t) => t.test.name));
  }
  return {
    runs: o.runs, notProven: [],
    tests: tests.map((t) => {
      const { errors, ...n } = results.get(t)!;
      const verdict: ProofVerdict = n.failed === n.runs ? 'broken' : n.failed ? 'unstable' : n.slowFailed ? 'slow-server' : 'stable';
      return {
        testId: t.test.id, name: t.test.name, source: t.source, verdict, ...n,
        errors: [...errors].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count).slice(0, 3),
        ...(t.test.quarantine && run.quarantine !== 'off' ? { quarantined: true } : {}),
      };
    }),
  };
}

export const unproven = (r: Pick<RunReport, 'proof'>): ProofResult[] => (r.proof?.tests ?? []).filter((t) => t.verdict !== 'stable' && !t.quarantined);

export function proofLine(t: ProofResult): string {
  const all = t.runs + t.slowRuns;
  const why = t.errors[0] ? `: ${t.errors[0].message}` : '';
  switch (t.verdict) {
    case 'stable': return `passed all ${all} runs`;
    case 'slow-server': return `failed ${t.slowFailed} of ${t.slowRuns} runs with a server 0.3 to 0.8 seconds slower, and no others${why}`;
    default: return `failed ${t.failed + t.slowFailed} of ${all} runs${why}`;
  }
}
