import { runSuite, vaultFor, type RunOptions } from '../ci/runner.js';
import { ConfigError } from '../ci/sources.js';
import type { LoadedTest, TestRunResult } from '../ci/types.js';
import { resolveFlows } from '../flows/resolve.js';
import { newSeed } from '../data/generators.js';
import type { Action } from '../model/actions.js';
import { shapeOf, type Bug, type BugKind, type JsonPath } from './mutate.js';
import { BugPlanter, Recorder, type PageWatcher } from './probe.js';

/**
 * Bug-catching score: plant a bug in the data a page receives, run the test,
 * and see whether it fails. A bug that changes nothing a person can see says
 * nothing about the test, so it is left out of the score.
 */

/** caught: the test failed. missed: the page looked different and the test still passed. */
export type Verdict = 'caught' | 'missed' | 'no-effect' | 'not-reached';

export interface Trial {
  bugId: string;
  testId: string;
  verdict: Verdict;
  /** caught: did a check fail, or did the test get stuck on a missing or changed element? */
  by?: 'check' | 'stuck';
  /** Step (1-based) that failed, or where the page first looked different. */
  step?: number;
  error?: string;
  /** missed: a line the page should show, and what it showed. */
  expected?: string;
  shown?: string;
}

export interface BugResult { id: string; endpoint: string; kind: BugKind; path: JsonPath; verdict: Verdict; caughtBy: string[]; missedBy: string[] }

export interface TestScore {
  testId: string;
  name: string;
  source: string;
  caught: number;
  missed: number;
  /** Bugs this test could have been tried on beyond the limit. */
  untried: number;
  /** Why the test has no score. */
  skipped?: string;
}

export interface BugScore {
  tool: 'healwright';
  version: 1;
  startedAt: number;
  finishedAt: number;
  /** Percent of visible bugs that at least one test caught; null when there were none. */
  score: number | null;
  caught: number;
  missed: number;
  /** Bugs with no visible effect, or that the page never received. Not in the score. */
  ignored: number;
  untried: number;
  bugs: BugResult[];
  tests: TestScore[];
  trials: Trial[];
}

export interface Plan { runs: Array<{ item: LoadedTest; bug: Bug }>; tests: TestScore[]; startedAt: number; watched: Map<string, [PageWatcher, PageWatcher]> }

export interface ScoreOptions {
  run: Omit<RunOptions, 'onResult' | 'onStart' | 'retries' | 'aiHealing' | 'ai' | 'updateTests' | 'browsers'>;
  /** Bugs per test. */
  maxBugs: number;
}

/** Runs every test twice as it is, and works out which bugs to plant from the answers its pages received. */
export async function planBugs(tests: LoadedTest[], o: ScoreOptions, onResult?: (r: TestRunResult, done: number, total: number) => void): Promise<Plan> {
  const startedAt = Date.now();
  const scores: TestScore[] = [];
  const usable: LoadedTest[] = [];
  for (const t of tests) {
    const s: TestScore = { testId: t.test.id, name: t.test.name, source: t.source, caught: 0, missed: 0, untried: 0 };
    scores.push(s);
    if ((t.test.platform ?? 'web') !== 'web') s.skipped = 'only web tests can be scored';
    else if (t.test.quarantine) s.skipped = 'quarantined';
    // One data row is enough to see what the test checks.
    else usable.push(t.test.dataRows?.length ? { ...t, test: { ...t.test, dataRows: t.test.dataRows.slice(0, 1) } } : t);
  }
  const ids = new Set(usable.map((t) => t.test.id));
  if (ids.size !== usable.length) throw new ConfigError('Two tests have the same id; give each test its own id to score them');

  const recorders = usable.flatMap(() => [new Recorder(), new Recorder()]);
  const jobs = usable.flatMap((t, i) => [0, 1].map((k) => ({ ...t, probe: recorders[i * 2 + k], seed: newSeed() })));
  const report = jobs.length ? await suite(jobs, o, onResult) : undefined;
  const runs: Plan['runs'] = [];
  const watched: Plan['watched'] = new Map();
  usable.forEach((item, i) => {
    const score = scores.find((s) => s.testId === item.test.id)!;
    const bad = report!.tests.slice(i * 2, i * 2 + 2).find((r) => r.outcome !== 'passed');
    if (bad) { score.skipped = `it does not pass without a bug: ${bad.error ?? bad.outcome}`; return; }
    const pair: [Recorder, Recorder] = [recorders[i * 2], recorders[i * 2 + 1]];
    const bugs = bugsFor(pair);
    if (!bugs.length) { score.skipped = 'its pages load no JSON data to break'; return; }
    watched.set(item.test.id, pair);
    score.untried = Math.max(0, bugs.length - o.maxBugs);
    for (const bug of bugs.slice(0, o.maxBugs)) runs.push({ item, bug });
  });
  return { runs, tests: scores, startedAt, watched };
}

/** Runs each planned test with its bug and works out the score. */
export async function scoreBugs(plan: Plan, o: ScoreOptions, onTrial?: (t: Trial, bug: Bug, test: string, done: number, total: number) => void): Promise<BugScore> {
  const { vault } = vaultFor(plan.runs.map((r) => { try { return resolveFlows(r.item.test, o.run.flows ?? (() => undefined)); } catch { return r.item.test; } }), o.run.env ?? process.env);
  for (const [k, v] of Object.entries(o.run.environment?.secrets ?? {})) vault.set(k, v);
  const mask = (s: string) => { const m = vault.mask(s); return m.length > 160 ? `${m.slice(0, 159)}…` : m; };

  const planters = plan.runs.map((r) => new BugPlanter(r.bug));
  const jobs = plan.runs.map((r, i) => ({ ...r.item, probe: planters[i], seed: newSeed() }));
  const trials: Trial[] = new Array(jobs.length);
  if (jobs.length) {
    let done = 0;
    await suite(jobs, o, undefined, (r, i) => {
      const { item, bug } = plan.runs[i];
      trials[i] = judge(r, planters[i], plan.watched.get(item.test.id)!, item.test.actions, bug, item.test.id, mask);
      onTrial?.(trials[i], bug, item.test.name, ++done, jobs.length);
    });
  }

  const bugs = new Map<string, BugResult>();
  trials.forEach((t, i) => {
    const { bug, item } = plan.runs[i];
    let b = bugs.get(bug.id);
    if (!b) bugs.set(bug.id, b = { ...bug, verdict: 'not-reached', caughtBy: [], missedBy: [] });
    if (t.verdict === 'caught') b.caughtBy.push(item.test.name);
    if (t.verdict === 'missed') b.missedBy.push(item.test.name);
    if (t.verdict === 'no-effect' && b.verdict === 'not-reached') b.verdict = 'no-effect';
    b.verdict = b.caughtBy.length ? 'caught' : b.missedBy.length ? 'missed' : b.verdict;
    const s = plan.tests.find((x) => x.testId === item.test.id)!;
    if (t.verdict === 'caught') s.caught++;
    if (t.verdict === 'missed') s.missed++;
  });
  const all = [...bugs.values()];
  const caught = all.filter((b) => b.verdict === 'caught').length;
  const missed = all.filter((b) => b.verdict === 'missed').length;
  return {
    tool: 'healwright', version: 1, startedAt: plan.startedAt, finishedAt: Date.now(),
    // Rounded down, so 100 means every one.
    score: caught + missed ? Math.floor((100 * caught) / (caught + missed)) : null,
    caught, missed, ignored: all.length - caught - missed, untried: plan.tests.reduce((n, t) => n + t.untried, 0),
    bugs: all, tests: plan.tests, trials,
  };
}

const suite = (jobs: LoadedTest[], o: ScoreOptions, onResult?: RunOptions['onResult'], onJob?: RunOptions['onJob']) =>
  runSuite(jobs, { ...o.run, retries: 0, aiHealing: 'off', screenshots: 'off', browsers: ['chromium'], quarantine: 'off', onResult, onJob });

const CHECKS = new Set<Action['type']>(['assert', 'snapshot', 'api', 'mcp']);

function judge(r: TestRunResult, planter: BugPlanter, clean: [PageWatcher, PageWatcher], actions: Action[], bug: Bug, testId: string, mask: (s: string) => string): Trial {
  const t = { bugId: bug.id, testId };
  if (!planter.hits) return { ...t, verdict: 'not-reached' };
  if (r.outcome !== 'passed') {
    const failed = r.failedStep !== undefined ? actions[r.failedStep] : undefined;
    return { ...t, verdict: 'caught', by: failed && CHECKS.has(failed.type) ? 'check' : 'stuck', ...(r.failedStep !== undefined ? { step: r.failedStep + 1 } : {}), ...(r.error ? { error: mask(r.error) } : {}) };
  }
  for (const [i, now] of [...planter.shown].sort((a, b) => a[0] - b[0])) {
    const a = clean[0].shown.get(i); const b = clean[1].shown.get(i);
    if (!a || !b) continue;
    const steady = [...a].filter((x) => b.has(x));
    const gone = steady.filter((x) => !now.has(x));
    // New text only counts on a page that reads the same every time.
    const added = steady.length === a.size && steady.length === b.size ? [...now].filter((x) => !a.has(x)) : [];
    if (gone.length || added.length) {
      const shown = gone[0] ? lookalike(gone[0], [...now].filter((x) => !a.has(x) && !b.has(x))) ?? added[0] : added[0];
      return { ...t, verdict: 'missed', step: i + 1, ...(gone[0] ? { expected: mask(gone[0]) } : {}), ...(shown ? { shown: mask(shown) } : {}) };
    }
  }
  return { ...t, verdict: 'no-effect' };
}

/** The line that took this one's place: most of its start and end are the same. */
function lookalike(was: string, lines: string[]): string | undefined {
  let best: string | undefined; let most = 0;
  for (const l of lines) {
    const n = Math.min(was.length, l.length);
    let start = 0; while (start < n && was[start] === l[start]) start++;
    let end = 0; while (end < n - start && was[was.length - 1 - end] === l[l.length - 1 - end]) end++;
    const share = (start + end) / Math.max(was.length, l.length);
    if (share > most) { most = share; best = l; }
  }
  return most >= 0.4 ? best : undefined;
}

/** Bugs worth planting, best first: the endpoints whose data is on the page, and the fields a person can read. */
function bugsFor(recorders: [Recorder, Recorder]): Bug[] {
  // Only text that reads the same in both clean runs: anything else cannot be judged.
  const text = [...recorders[0].shown].flatMap(([i, s]) => [...s].filter((l) => recorders[1].shown.get(i)?.has(l))).join('\n');
  const perEndpoint: Array<{ visible: number; bugs: Bug[] }> = [];
  for (const [endpoint, answers] of recorders[0].answers) {
    // An endpoint the test does not call every time cannot be judged.
    if (!recorders[1].answers.has(endpoint)) continue;
    const shape = shapeOf(answers);
    // The answers were read as one list, so each path starts with "every answer".
    const own = (p: JsonPath) => p.slice(1);
    const make = (kind: BugKind, path: JsonPath): Bug => ({ id: `${endpoint} ${kind} ${JSON.stringify(path)}`, endpoint, kind, path });
    const fields = shape.fields.map((f) => ({ path: own(f.path), visible: f.samples.some((v) => onPage(v, text)), bool: typeof f.samples[0] === 'boolean' }));
    const lists = shape.lists.filter((l) => l.path.length);
    const visible = fields.filter((f) => f.visible);
    perEndpoint.push({
      visible: visible.length,
      bugs: [
        make('error', []),
        ...visible.slice(0, 1).map((f) => make('wrong-value', f.path)),
        ...lists.map((l) => make('empty-list', own(l.path))),
        ...visible.slice(1).map((f) => make('wrong-value', f.path)),
        ...lists.filter((l) => l.length > 1).map((l) => make('missing-item', own(l.path))),
        ...fields.filter((f) => !f.visible).sort((a, b) => Number(b.bool) - Number(a.bool)).map((f) => make('wrong-value', f.path)),
      ],
    });
  }
  perEndpoint.sort((a, b) => b.visible - a.visible);
  const out: Bug[] = [];
  for (let i = 0; perEndpoint.some((e) => e.bugs[i]); i++) for (const e of perEndpoint) if (e.bugs[i]) out.push(e.bugs[i]);
  return out;
}

/** Whether a value from an answer can be read on the page, allowing for the usual number formats. */
export function onPage(v: unknown, text: string): boolean {
  if (typeof v === 'string') { const s = v.replace(/\s+/g, ' ').trim(); return s.length > 1 && text.toLowerCase().includes(s.toLowerCase()); }
  if (typeof v !== 'number') return false;
  const forms = new Set([v, v / 100].flatMap((n) => [String(n), n.toFixed(2), n.toLocaleString('en-US'), n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })]));
  return [...forms].some((f) => new RegExp(`(?<![\\d.,])${f.replace(/[.\-+]/g, '\\$&')}(?![\\d]|[.,]\\d)`).test(text));
}
