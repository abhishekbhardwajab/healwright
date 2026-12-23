import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, filterTests, type TestSource } from '../ci/sources.js';
import { browserInstalled } from '../recorder/browser.js';
import type { SnapshotStore } from '../visual/store.js';
import { advice, bugScoreMarkdown, consoleSummary, describeBug, writeBugScore } from '../bugscore/report.js';
import { planBugs, scoreBugs, type ScoreOptions } from '../bugscore/score.js';
import { environmentFor, exceptionsFor } from './mcpserver.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

/** Shared with "healwright run". */
interface Shared {
  source: (values: Record<string, unknown>, positionals: string[], io: Io, tenant: string) => TestSource;
  snapshots: (src: TestSource, dir: string | undefined, positionals: string[], cwd: string, tenant: string) => SnapshotStore;
}

export const BUG_SCORE_HELP = `healwright bug-score: find out which bugs your tests would miss

Runs each test twice as it is, then again with one bug at a time planted in the JSON data its
pages receive: a server error, an empty list, a missing item or a wrong value. A test that fails
caught the bug. If the page visibly changed and the test still passed, it missed the bug, and the
report says which check to add.

The bugs exist only in the test browser; your server is not changed by them. The tests do run many
times and do everything they normally do, so use a test environment.

Usage:
  healwright bug-score <test files or folders...> [options]
  healwright bug-score --data-dir <dir> | --server <url> [--token <token>] [options]

Options:
  --base-url <url>       Run against this address (default: HEALWRIGHT_BASE_URL)
  --env <name>           Environment profile (--env-file for another file, --confirm-protected for a protected one)
  --grep, --grep-invert <regex>, --project <id>   Choose tests
  --max-bugs <n>         Bugs to plant per test, the most telling first (default 12)
  --list                 Run the tests as they are and print the bugs that would be planted
  --fail-under <n>       Exit 1 when the score is below n percent
  --workers <n>          Tests in parallel (default 1)
  --step-timeout <sec>   Wait limit per step (default 5)
  --test-timeout <sec>   Limit per run of a test (default 120)
  --var <name=value>     Test variable, may repeat
  --snapshot-dir <dir>   Baseline images for visual checks
  --report-dir <dir>     index.html, bug-score.json and summary.md (default: healwright-bug-score)

Exit codes: 0 done, 1 below --fail-under or no test passes on its own, 2 configuration error.
See docs/BUG_SCORE.md.
`;

export async function bugScoreCmd(argv: string[], io: Io, shared: Shared): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, strict: true, allowPositionals: true,
    options: {
      'data-dir': { type: 'string' }, server: { type: 'string' }, token: { type: 'string' }, tenant: { type: 'string' }, project: { type: 'string' },
      grep: { type: 'string' }, 'grep-invert': { type: 'string' }, 'base-url': { type: 'string' }, env: { type: 'string' }, 'env-file': { type: 'string' },
      'confirm-protected': { type: 'boolean' }, 'max-bugs': { type: 'string' }, list: { type: 'boolean' }, 'fail-under': { type: 'string' }, workers: { type: 'string' },
      'step-timeout': { type: 'string' }, 'test-timeout': { type: 'string' }, var: { type: 'string', multiple: true }, 'snapshot-dir': { type: 'string' },
      'report-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) { io.out(BUG_SCORE_HELP); return 0; }
  const num = (flag: 'max-bugs' | 'fail-under' | 'workers' | 'step-timeout' | 'test-timeout', min: number, max: number) => {
    const v = values[flag];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!v.trim() || !Number.isInteger(n) || n < min || n > max) throw new ConfigError(`--${flag} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const maxBugs = num('max-bugs', 1, 500) ?? 12;
  const failUnder = num('fail-under', 0, 100);
  const workers = num('workers', 1, 64) ?? 1;
  const stepTimeoutMs = (num('step-timeout', 1, 600) ?? 5) * 1000;
  const testTimeoutMs = (num('test-timeout', 1, 3600) ?? 120) * 1000;
  const variables: Record<string, string> = {};
  for (const kv of values.var ?? []) {
    const i = kv.indexOf('=');
    if (i < 1) throw new ConfigError(`--var expects name=value, got "${kv}"`);
    variables[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const baseUrl = values['base-url'] ?? io.env.HEALWRIGHT_BASE_URL ?? undefined;
  if (baseUrl && !/^https?:\/\/[^/]/i.test(baseUrl)) throw new ConfigError(`--base-url must be an http(s) URL, got "${baseUrl}"`);
  if (!browserInstalled('chromium')) throw new ConfigError('Browser not installed: chromium. Install with: npx playwright install --with-deps chromium');

  const tenant = values.tenant ?? io.env.HEALWRIGHT_TENANT ?? 'default';
  const environment = environmentFor(values, io);
  const src = shared.source(values, positionals, io, tenant);
  const all = await src.load();
  const flows = new Map(all.filter((t) => t.test.kind === 'flow').map((t) => [t.test.id, t.test]));
  const tests = filterTests(all, { project: values.project, grep: values.grep, grepInvert: values['grep-invert'] }).filter((t) => t.test.kind !== 'flow');
  if (!tests.length) { io.err(`healwright: no tests found in ${src.describe()}${all.length ? ' matching the filters' : ''}`); return 2; }

  const artifactsDir = mkdtempSync(path.join(os.tmpdir(), 'healwright-bugs-'));
  const o: ScoreOptions = {
    maxBugs,
    run: {
      artifactsDir, tenant, baseUrl, environment, workers, stepTimeoutMs, testTimeoutMs, variables, env: io.env, flows: (id) => flows.get(id),
      // The clean runs and the broken ones are treated alike: a step that fails is not tried again.
      stepRetries: 0, exceptions: exceptionsFor(io), snapshots: { store: shared.snapshots(src, values['snapshot-dir'], positionals, io.cwd, tenant), missing: 'fail' },
    },
  };
  try {
    io.out(`healwright: running ${tests.length} test(s) twice without bugs first`);
    const plan = await planBugs(tests, o);
    const scored = plan.tests.filter((t) => !t.skipped).length;
    if (values.list) {
      for (const r of plan.runs) io.out(`${r.item.test.name}\t${describeBug(r.bug)}`);
      for (const t of plan.tests) if (t.skipped) io.out(`${t.name}\tnot scored: ${t.skipped}`);
      io.out(`${plan.runs.length} run(s) with a bug`);
      return 0;
    }
    if (plan.runs.length) io.out(`healwright: planting ${plan.runs.length} bug(s) in ${scored} test(s), one per run`);
    const report = await scoreBugs(plan, o, (t, bug, name, i, n) => {
      const what = t.verdict === 'caught' ? 'caught ' : t.verdict === 'missed' ? 'MISSED ' : 'ignored';
      io.out(`[${i}/${n}] ${what} ${name}: ${describeBug(bug)}${t.verdict === 'missed' ? `. ${advice(t)}` : ''}`);
    });
    const dir = path.resolve(io.cwd, values['report-dir'] ?? 'healwright-bug-score');
    const files = writeBugScore(report, dir);
    io.out(`\n${consoleSummary(report)}\n\nReport: ${path.relative(io.cwd, files.html) || files.html}`);
    if (io.env.GITHUB_STEP_SUMMARY) {
      try { appendFileSync(io.env.GITHUB_STEP_SUMMARY, bugScoreMarkdown(report) + '\n'); } catch (e) { io.err(`healwright: could not write the job summary: ${(e as Error).message}`); }
    }
    if (plan.tests.every((t) => t.skipped?.startsWith('it does not pass'))) { io.err('healwright: no test passes without a planted bug, so there is nothing to score'); return 1; }
    if (failUnder !== undefined && (report.score === null || report.score < failUnder)) {
      io.err(`healwright: ${report.score === null ? 'there is no score' : `the score is ${report.score}%`}, and --fail-under is ${failUnder}`);
      return 1;
    }
    return 0;
  } finally { rmSync(artifactsDir, { recursive: true, force: true }); }
}
