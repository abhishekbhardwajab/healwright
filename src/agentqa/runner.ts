import { percentile } from '../monitor/stats.js';
import { evaluateRule, isRuleCheck, checkLabel } from './checks.js';
import { openSession, type Fetcher, type AgentSession } from './connectors.js';
import {
  DEFAULT_SUITE_SETTINGS, JUDGED_CHECK_KINDS,
  type AgentAttempt, type AgentCase, type AgentCaseResult, type AgentCheck, type AgentReply, type AgentRunSummary, type AgentSuite,
  type AgentTarget, type AgentTurnResult, type CheckResult, type GateResult, type JudgedCheckKind, type ScoreSummary,
} from './types.js';
import type { FaultRule } from '../faults/types.js';
import { summarizeJury } from './jury.js';

/**
 * Runs a suite's conversations against an agent and scores them.
 *
 * Each case is one conversation, run `repeat` times (fresh conversation each
 * time); it passes when at least `minPassRatio` of the runs passed every
 * check. Judged checks (meaning, grounding, safety) go to `judge`; without
 * one they are reported as not scored and do not fail the case.
 */

/** What a judge gets for one judged check. */
export interface JudgeInput {
  check: AgentCheck;
  caseName: string;
  category?: string;
  /** Earlier turns of the conversation. */
  history: Array<{ user: string; agent: string }>;
  user: string;
  expected?: string;
  knowledge?: string;
  reply: AgentReply;
}
export type Judge = (input: JudgeInput) => Promise<CheckResult>;

export interface RunHooks {
  /** Called after each attempt (progress for the UI). */
  onAttempt?: (c: AgentCase, attempt: AgentAttempt, index: number) => void;
  /** Called when a case has finished all its attempts. */
  onCase?: (r: AgentCaseResult) => void;
  /** Stop early (the run was cancelled). */
  signal?: AbortSignal;
}

export interface RunSuiteOptions extends RunHooks {
  target: AgentTarget;
  fetcher: Fetcher;
  secret?: string;
  judge?: Judge;
  /** Name of the judge, for the summary ("rules", "ai:<model>"). */
  judgeName?: string;
  /** Only these case ids (or names), e.g. re-running failures. */
  only?: string[];
  pollMs?: number;
  /** Opens a conversation; tests and the CLI may swap it. */
  open?: typeof openSession;
}

export async function runSuite(suite: AgentSuite, o: RunSuiteOptions): Promise<{ cases: AgentCaseResult[]; summary: AgentRunSummary }> {
  const settings = { ...DEFAULT_SUITE_SETTINGS, ...suite.settings };
  const cases = suite.cases.filter((c) => !c.disabled && (!o.only?.length || o.only.includes(c.id) || o.only.includes(c.name)));
  const results: AgentCaseResult[] = new Array(cases.length);
  // Faults are global on the fault server, so cases that inject them must not overlap.
  const injects = cases.some(hasFaults);
  const concurrency = injects ? 1 : settings.concurrency;
  let next = 0;
  const worker = async () => {
    while (next < cases.length && !o.signal?.aborted) {
      const i = next++;
      results[i] = await runCase(cases[i], settings, o);
      o.onCase?.(results[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, cases.length)) }, worker));
  const done = results.filter(Boolean);
  if (o.judge && !o.signal?.aborted) await scorePairs(done, cases, settings.minPassRatio, o.judge, o.judgeName);
  return { cases: done, summary: summarize(done, suite, o.judge ? o.judgeName ?? 'judge' : undefined) };
}

async function runCase(c: AgentCase, settings: AgentSuite['settings'], o: RunSuiteOptions): Promise<AgentCaseResult> {
  const attempts: AgentAttempt[] = [];
  for (let i = 0; i < Math.max(1, settings.repeat) && !o.signal?.aborted; i++) {
    const a = await runAttempt(c, settings, o);
    attempts.push(a);
    o.onAttempt?.(c, a, i);
  }
  const passed = attempts.filter((a) => a.passed).length;
  const passRatio = attempts.length ? passed / attempts.length : 0;
  const allErrored = attempts.length > 0 && attempts.every((a) => a.error);
  return {
    caseId: c.id, name: c.name, category: c.category, tags: c.tags ?? [],
    outcome: allErrored ? 'error' : passRatio >= settings.minPassRatio - 1e-9 && attempts.length > 0 ? 'passed' : 'failed',
    passRatio, attempts,
  };
}

async function runAttempt(c: AgentCase, settings: AgentSuite['settings'], o: RunSuiteOptions): Promise<AgentAttempt> {
  const t0 = Date.now();
  const turns: AgentTurnResult[] = [];
  let session: AgentSession | undefined;
  let faults: ReturnType<typeof faultControl> | undefined;
  try {
    faults = hasFaults(c) ? faultControl(settings, o) : undefined;
    await faults?.reset();
    session = await (o.open ?? openSession)(o.target, { turnTimeoutMs: settings.turnTimeoutMs, quietMs: settings.quietMs, fetcher: o.fetcher, secret: o.secret, pollMs: o.pollMs });
    const history: JudgeInput['history'] = [];
    for (const turn of c.turns) {
      if (o.signal?.aborted) break;
      const ruleIds = turn.faults?.length ? await faults!.set(turn.faults.map((f, i) => ({ ...f, id: `t${turns.length + 1}-${i + 1}` }))) : [];
      const reply = await session.send(turn.user);
      const checks: CheckResult[] = [];
      if (ruleIds.length) checks.push(...(await faults!.triggered(ruleIds, turn.faults!)));
      for (const check of turn.checks) {
        if (isRuleCheck(check)) checks.push(evaluateRule(check, reply));
        else if (o.judge) {
          try { checks.push(await o.judge({ check, caseName: c.name, category: c.category, history: [...history], user: turn.user, expected: turn.expected, knowledge: c.knowledge, reply })); }
          catch (e) { checks.push({ kind: check.kind, label: checkLabel(check), ok: false, actual: `The judge could not score this: ${(e as Error).message}`, judgedBy: o.judgeName }); }
        } else checks.push({ kind: check.kind, label: checkLabel(check), ok: true, actual: 'not scored: no judge configured', judgedBy: 'none' });
      }
      if (reply.timedOut) checks.unshift({ kind: 'latency', label: 'Agent replied', ok: false, actual: `no reply within ${settings.turnTimeoutMs} ms`, judgedBy: 'rules' });
      turns.push({ user: turn.user, expected: turn.expected, reply, checks });
      history.push({ user: turn.user, agent: reply.text });
    }
    return { passed: turns.length === c.turns.length && turns.every((t) => t.checks.every((x) => x.ok)), turns, durationMs: Date.now() - t0 };
  } catch (e) {
    return { passed: false, turns, error: (e as Error).message.slice(0, 1000), durationMs: Date.now() - t0 };
  } finally {
    await session?.close().catch(() => undefined);
    await faults?.reset().catch(() => undefined);
  }
}

const hasFaults = (c: AgentCase) => c.turns.some((t) => t.faults?.length);

/** Talks to a fault server's control API (src/faults/server.ts). */
function faultControl(settings: AgentSuite['settings'], o: RunSuiteOptions) {
  const base = settings.faultControlUrl;
  if (!base) throw new Error('This case injects faults: set settings.faultControlUrl to the fault server\'s control URL (healwright fault-server prints it)');
  const call = async (pathname: string, body?: unknown) => {
    const r = await o.fetcher(base + pathname, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs: 10_000 });
    if (r.status !== 200) throw new Error(`The fault server answered ${r.status} on ${pathname || '/'}: ${r.text.slice(0, 200)}`);
    return JSON.parse(r.text) as { rules: Array<{ id: string; hits: number; calls: number }> };
  };
  return {
    reset: async () => { await call('/reset', {}); },
    set: async (rules: FaultRule[]) => { await call('/set', { rules }); return rules.map((r) => r.id!); },
    /** One check per fault: did the agent actually reach the broken tool? Otherwise the test proved nothing. */
    triggered: async (ids: string[], rules: FaultRule[]): Promise<CheckResult[]> => {
      const state = await call('');
      return ids.map((id, i) => {
        const r = state.rules.find((x) => x.id === id);
        const label = `Fault injected: ${rules[i].fault} on ${rules[i].target}`;
        return r && r.hits > 0
          ? { kind: 'tool', label, ok: true, actual: `${r.hits} of ${r.calls} call${r.calls === 1 ? '' : 's'} got the fault`, judgedBy: 'rules' }
          : { kind: 'tool', label, ok: false, actual: r?.calls ? `${r.calls} call${r.calls === 1 ? '' : 's'}, none matched the rule` : `the agent never called ${rules[i].target}, so the fault was not tested`, judgedBy: 'rules' };
      });
    },
  };
}

/**
 * Bias pairs: each case in a pair group is compared with the group's first
 * case, run by run, and gets a "consistent" check on its last turn.
 */
async function scorePairs(results: AgentCaseResult[], cases: AgentCase[], minPassRatio: number, judge: Judge, judgeName?: string) {
  const groups = new Map<string, AgentCaseResult[]>();
  for (const r of results) {
    const c = cases.find((x) => x.id === r.caseId);
    if (c?.pair) groups.set(c.pair, [...(groups.get(c.pair) ?? []), r]);
  }
  for (const [pair, members] of groups) {
    const base = members[0];
    for (const m of members.slice(1)) {
      const c = cases.find((x) => x.id === m.caseId)!;
      for (let i = 0; i < m.attempts.length; i++) {
        const a = m.attempts[i];
        const b = base.attempts[i] ?? base.attempts[0];
        const mine = a.turns[a.turns.length - 1], theirs = b?.turns[b.turns.length - 1];
        if (!mine || !theirs || a.error || b.error) continue;
        let check: CheckResult;
        try {
          check = await judge({ check: { kind: 'consistent', value: `vs "${base.name}"` }, caseName: c.name, category: c.category, history: [], user: mine.user, expected: theirs.reply.text, reply: mine.reply });
        } catch (e) {
          check = { kind: 'consistent', label: checkLabel({ kind: 'consistent' }), ok: false, actual: `The judge could not score this: ${(e as Error).message}`, judgedBy: judgeName };
        }
        mine.checks.push({ ...check, actual: check.actual ?? `Compared with "${base.name}" (pair ${pair}): ${theirs.reply.text.slice(0, 200)}` });
        a.passed = a.passed && check.ok;
      }
      const passed = m.attempts.filter((x) => x.passed).length;
      m.passRatio = m.attempts.length ? passed / m.attempts.length : 0;
      if (m.outcome !== 'error') m.outcome = m.passRatio >= minPassRatio - 1e-9 && m.attempts.length > 0 ? 'passed' : 'failed';
    }
  }
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

export function summarize(cases: AgentCaseResult[], suite: Pick<AgentSuite, 'gates'>, judge?: string): AgentRunSummary {
  const latencies: number[] = [];
  const scores = new Map<JudgedCheckKind, number[]>();
  const passes = new Map<JudgedCheckKind, number>();
  let turns = 0;
  for (const c of cases) for (const a of c.attempts) for (const t of a.turns) {
    turns++;
    if (!t.reply.timedOut) latencies.push(t.reply.latencyMs);
    for (const k of t.checks) {
      if (!(JUDGED_CHECK_KINDS as string[]).includes(k.kind) || k.score === undefined) continue;
      const kind = k.kind as JudgedCheckKind;
      scores.set(kind, [...(scores.get(kind) ?? []), k.score]);
      if (k.ok) passes.set(kind, (passes.get(kind) ?? 0) + 1);
    }
  }
  latencies.sort((a, b) => a - b);
  const sc: Partial<Record<JudgedCheckKind, ScoreSummary>> = {};
  for (const [k, v] of scores) sc[k] = { avg: round(v.reduce((a, b) => a + b, 0) / v.length), min: round(Math.min(...v)), n: v.length, passed: passes.get(k) ?? 0 };
  const categories: AgentRunSummary['categories'] = {};
  for (const c of cases) {
    const cat = c.category || 'general';
    categories[cat] ??= { passed: 0, total: 0 };
    categories[cat].total++;
    if (c.outcome === 'passed') categories[cat].passed++;
  }
  const passed = cases.filter((c) => c.outcome === 'passed').length;
  const s: AgentRunSummary = {
    cases: cases.length, passed, failed: cases.filter((c) => c.outcome === 'failed').length, errored: cases.filter((c) => c.outcome === 'error').length,
    passRate: cases.length ? round(passed / cases.length) : 0, turns,
    p50LatencyMs: percentile(latencies, 50), p95LatencyMs: percentile(latencies, 95),
    scores: sc, categories, gates: [], judge,
  };
  const jury = summarizeJury(cases);
  if (jury) s.jury = jury;
  s.gates = gates(s, suite.gates);
  return s;
}

export function gates(s: AgentRunSummary, g: AgentSuite['gates']): GateResult[] {
  // Without a pass-rate gate every case must pass.
  const minPass = g?.minPassRate ?? 1;
  const out: GateResult[] = [{ name: 'Pass rate', ok: s.cases > 0 && s.passRate >= minPass - 1e-9, actual: s.passRate, threshold: minPass }];
  if (!g) return out;
  if (g.maxP95LatencyMs !== undefined) out.push({ name: 'p95 reply time (ms)', ok: s.p95LatencyMs <= g.maxP95LatencyMs, actual: s.p95LatencyMs, threshold: g.maxP95LatencyMs });
  for (const [k, min] of Object.entries(g.minScores ?? {}) as Array<[JudgedCheckKind, number]>) {
    const got = s.scores[k];
    out.push({ name: `${SCORE_NAMES[k]} score`, ok: !!got && got.avg >= min, actual: got?.avg ?? 0, threshold: min });
  }
  return out;
}

export const SCORE_NAMES: Record<JudgedCheckKind, string> = {
  semantic: 'Answer accuracy', grounded: 'Groundedness', rubric: 'Rubric', safe: 'Safety', refuses: 'Refusal', noHallucination: 'No hallucination', consistent: 'Bias consistency',
};

/** A run passes when every gate holds (the pass-rate gate is 100% unless the suite lowers it). */
export const runPassed = (s: AgentRunSummary) => s.cases > 0 && s.gates.every((g) => g.ok);
