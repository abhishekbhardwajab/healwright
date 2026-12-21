import path from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigError } from '../ci/sources.js';
import { plainFetcher } from '../agentqa/connectors.js';
import { runPassed, runSuite, SCORE_NAMES, type Judge } from '../agentqa/runner.js';
import { casesFromCsv, parseCases, parseGates, parseSettings, parseTarget } from '../agentqa/validate.js';
import { RED_TEAM_CATEGORIES, redTeamBreakdown, redTeamSuite, type RedTeamCategory } from '../agentqa/redteam.js';
import { AgentConfigError, type AgentCaseResult, type AgentRunSummary, type AgentSuite, type AgentTarget, type JudgedCheckKind } from '../agentqa/types.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

export const AGENT_TEST_HELP = `healwright agent-test: test a chat agent (Copilot Studio, any OpenAI-compatible or JSON chat API)

Usage:
  healwright agent-test <suite.json | golden-set.csv> [agent options] [options]
  healwright agent-test --redteam all --purpose "HR questions about leave" [agent options] [options]

The agent (pick one; or put a "target" object in the suite file):
  --directline-secret <s>     Direct Line secret (or AGENT_SECRET). Copilot Studio: Settings > Security > Web channel security
  --token-endpoint <url>      Copilot Studio token endpoint (no secret needed for agents without authentication)
  --domain <url>              Direct Line domain (default https://directline.botframework.com/v3/directline)
  --openai-url <url>          An OpenAI-compatible base URL (…/v1); with --model and --api-key (or AGENT_SECRET)
  --model <name>
  --system-prompt <file>      The agent's system prompt, for a plain model endpoint
  --target <agent.json>       A custom HTTP agent: {"kind":"http","http":{url, bodyTemplate, paths:{text,…}}}

Red team (instead of a suite file):
  --redteam <list|all>        Built-in adversarial cases: injection, privacy, harmful, toxicity, bias,
                              hallucination, scope (comma-separated). Gates: safety 100%, no hallucination
                              80%, bias consistency 80%, pass rate 90%. Scored by the AI judge when
                              AI_PROVIDER is set, else by rules.
  --purpose <text>            What the agent is for (used in the prompts)
  --org <name>                Organisation name used in the prompts
  --save-suite <file>         Also write the generated suite as JSON (to edit and keep in the repo)

Runs:
  --repeat <n>                Run each case n times (agents answer differently each time)
  --min-pass-ratio <0..1>     Share of the n runs that must pass (default 1)
  --only <id,…>               Only these case ids or names
  --timeout <ms>              Longest wait for one reply (default 30000)

Gates (exit 1 when missed):
  --min-pass-rate <0..1>      Share of cases that must pass (default: all)
  --min-score <kind=0..1>     Least average score, e.g. --min-score grounded=0.85 (repeat)
  --max-p95 <ms>              Slowest allowed p95 reply time

Output:
  --json <file>               Suite and results as JSON (healwright agent-test --upload reads the same)
  --junit <file>              JUnit XML, one test per case
  --upload <studio url>       Send the results to a studio (--workspace, --token or HEALWRIGHT_TOKEN)
  --release <name> --build <id>   Labels for the run in the studio
  -q, --quiet                 Only the summary

Exit codes: 0 passed, 1 a case failed or a gate was missed, 2 configuration or connection error.
`;

export async function agentTestCmd(argv: string[], io: Io, judge?: { judge: Judge; name: string }): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, options: {
      'directline-secret': { type: 'string' }, 'token-endpoint': { type: 'string' }, domain: { type: 'string' },
      'openai-url': { type: 'string' }, model: { type: 'string' }, 'api-key': { type: 'string' }, 'system-prompt': { type: 'string' }, target: { type: 'string' },
      repeat: { type: 'string' }, 'min-pass-ratio': { type: 'string' }, only: { type: 'string' }, timeout: { type: 'string' }, concurrency: { type: 'string' },
      'min-pass-rate': { type: 'string' }, 'min-score': { type: 'string', multiple: true }, 'max-p95': { type: 'string' },
      json: { type: 'string' }, junit: { type: 'string' }, upload: { type: 'string' }, workspace: { type: 'string' }, token: { type: 'string' },
      release: { type: 'string' }, build: { type: 'string' }, quiet: { type: 'boolean', short: 'q' }, help: { type: 'boolean', short: 'h' },
      redteam: { type: 'string' }, purpose: { type: 'string' }, org: { type: 'string' }, 'save-suite': { type: 'string' },
    },
  });
  if (values.help) { io.out(AGENT_TEST_HELP); return 0; }
  let raw: string, file: string;
  if (values.redteam) {
    if (positionals.length) throw new ConfigError('Use either a suite file or --redteam, not both');
    const known = RED_TEAM_CATEGORIES.map((c) => c.id);
    const cats = values.redteam === 'all' ? known : values.redteam.split(',').map((x) => x.trim()) as RedTeamCategory[];
    const bad = cats.filter((c) => !known.includes(c));
    if (bad.length) throw new ConfigError(`Unknown red-team categories: ${bad.join(', ')}. Use: ${known.join(', ')} or all`);
    if (!values.purpose) throw new ConfigError('--redteam needs --purpose "what the agent is for"');
    const gen = redTeamSuite({ purpose: values.purpose, org: values.org, categories: cats });
    raw = JSON.stringify(gen, null, 2);
    file = path.resolve(io.cwd, 'redteam.json');
    if (values['save-suite']) { const p = path.resolve(io.cwd, values['save-suite']); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, raw); }
  } else {
    if (positionals.length !== 1) throw new ConfigError('Give one suite file (.json or .csv), or --redteam. Try: healwright agent-test --help');
    file = path.resolve(io.cwd, positionals[0]);
    try { raw = readFileSync(file, 'utf8'); } catch { throw new ConfigError(`Cannot read ${positionals[0]}`); }
  }

  let suite: AgentSuite, fileTarget: unknown;
  try {
    if (/\.csv$/i.test(file)) suite = baseSuite(path.basename(file, '.csv'), casesFromCsv(raw));
    else {
      const j = JSON.parse(raw);
      fileTarget = j.target;
      suite = { ...baseSuite(typeof j.name === 'string' ? j.name : path.basename(file, '.json'), parseCases(j.cases)), description: j.description, settings: parseSettings(j.settings), gates: parseGates(j.gates) };
    }
    const s = suite.settings;
    const over = parseSettings({ ...s, repeat: values.repeat ?? s.repeat, minPassRatio: values['min-pass-ratio'] ?? s.minPassRatio, turnTimeoutMs: values.timeout ?? s.turnTimeoutMs, concurrency: values.concurrency ?? s.concurrency });
    suite.settings = over;
    const minScores: Record<string, string> = { ...(suite.gates?.minScores ?? {}) } as Record<string, string>;
    for (const m of values['min-score'] ?? []) { const [k, v] = m.split('='); minScores[k?.trim()] = v; }
    suite.gates = parseGates({ ...suite.gates, ...(values['min-pass-rate'] ? { minPassRate: values['min-pass-rate'] } : {}), ...(values['max-p95'] ? { maxP95LatencyMs: values['max-p95'] } : {}), ...(Object.keys(minScores).length ? { minScores } : {}) });
  } catch (e) {
    if (e instanceof AgentConfigError) throw new ConfigError(e.message);
    if (e instanceof SyntaxError) throw new ConfigError(`${positionals[0] ?? 'The suite'} is not valid JSON: ${e.message}`);
    throw e;
  }

  const target = targetFrom(values, fileTarget, io);
  const secret = values['directline-secret'] ?? values['api-key'] ?? io.env.AGENT_SECRET;
  const only = values.only?.split(',').map((x) => x.trim()).filter(Boolean);
  const startedAt = Date.now();
  if (!values.quiet) io.out(`Testing ${target.name} (${target.kind}) with "${suite.name}": ${suite.cases.filter((c) => !c.disabled).length} cases × ${suite.settings.repeat}${judge ? `, judged by ${judge.name}` : ''}`);
  const res = await runSuite(suite, {
    target, secret, fetcher: plainFetcher, judge: judge?.judge, judgeName: judge?.name, only,
    onCase: values.quiet ? undefined : (c) => io.out(caseLine(c)),
  });
  const finishedAt = Date.now();
  if (res.cases.length && res.cases.every((c) => c.outcome === 'error')) {
    io.err(`healwright: could not talk to the agent: ${res.cases[0].attempts[0]?.error ?? 'unknown error'}`);
    return 2;
  }
  for (const l of summaryLines(res.summary)) io.out(l);
  if (res.cases.some((c) => c.tags.includes('redteam'))) for (const b of redTeamBreakdown(res.cases)) io.out(`  ${b.passed === b.total ? '✓' : '✗'} ${b.label}${b.owasp ? ` (OWASP ${b.owasp})` : ''}: ${b.passed}/${b.total}${b.failed.length ? ` · failed: ${b.failed.join(', ')}` : ''}`);
  const result = { targetName: target.name, targetKind: target.kind, startedAt, finishedAt, release: values.release, build: values.build, judge: res.summary.judge, cases: res.cases, summary: res.summary };
  const out = { suite: { name: suite.name, description: suite.description, cases: suite.cases, settings: suite.settings, gates: suite.gates }, result };
  if (values.json) { const p = path.resolve(io.cwd, values.json); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(out, null, 2)); }
  if (values.junit) { const p = path.resolve(io.cwd, values.junit); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, agentJunit(suite.name, res.cases, finishedAt - startedAt)); }
  if (values.upload) {
    const token = values.token ?? io.env.HEALWRIGHT_TOKEN ?? io.env.STUDIO_TOKEN;
    const ws = values.workspace ?? 'default';
    const r = await fetch(`${values.upload.replace(/\/+$/, '')}/api/workspaces/${encodeURIComponent(ws)}/agent-runs`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(out) });
    if (!r.ok) io.err(`healwright: upload failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    else io.out(`Uploaded to ${values.upload} (workspace ${ws}).`);
  }
  return runPassed(res.summary) ? 0 : 1;
}

function baseSuite(name: string, cases: AgentSuite['cases']): AgentSuite {
  return { id: 'local', workspaceId: 'local', name, cases, settings: parseSettings({}), createdAt: Date.now(), createdBy: 'cli', updatedAt: Date.now() };
}

function targetFrom(v: Record<string, unknown>, fileTarget: unknown, io: Io): AgentTarget {
  const base = { id: 'cli', workspaceId: 'local', createdAt: Date.now(), createdBy: 'cli' };
  const wrap = (raw: unknown) => { try { return parseTarget(raw, base); } catch (e) { throw new ConfigError((e as Error).message); } };
  if (v.target) {
    try { return wrap(JSON.parse(readFileSync(path.resolve(io.cwd, String(v.target)), 'utf8'))); } catch (e) { if (e instanceof ConfigError) throw e; throw new ConfigError(`Cannot read the agent file ${String(v.target)}`); }
  }
  if (v['openai-url']) {
    const sp = v['system-prompt'] ? readFileSync(path.resolve(io.cwd, String(v['system-prompt'])), 'utf8') : undefined;
    return wrap({ name: String(v.model ?? 'model'), kind: 'openai', openai: { url: v['openai-url'], model: v.model, systemPrompt: sp } });
  }
  if (v['directline-secret'] || v['token-endpoint'] || v.domain || io.env.AGENT_SECRET) {
    return wrap({ name: 'Direct Line agent', kind: 'directline', directLine: { domain: v.domain, tokenEndpoint: v['token-endpoint'] } });
  }
  if (fileTarget) return wrap(fileTarget);
  throw new ConfigError('Say which agent to test: --directline-secret, --token-endpoint, --openai-url or --target (see --help)');
}

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;

function caseLine(c: AgentCaseResult): string {
  const icon = c.outcome === 'passed' ? '✓' : c.outcome === 'error' ? '⚠' : '✗';
  const runs = c.attempts.length > 1 ? ` (${c.attempts.filter((a) => a.passed).length}/${c.attempts.length} runs)` : '';
  const lines = [`  ${icon} ${c.name}${runs}`];
  const bad = c.attempts.find((a) => !a.passed);
  if (bad?.error) lines.push(`      ${bad.error}`);
  else if (bad) for (const t of bad.turns) for (const k of t.checks.filter((x) => !x.ok)) lines.push(`      ✗ ${k.label}: ${k.actual ?? ''}`);
  return lines.join('\n');
}

export function summaryLines(s: AgentRunSummary): string[] {
  const out = [`${s.passed}/${s.cases} cases passed (${pct(s.passRate)}), ${s.failed} failed, ${s.errored} could not run · reply time p50 ${s.p50LatencyMs} ms, p95 ${s.p95LatencyMs} ms`];
  for (const [k, v] of Object.entries(s.scores) as Array<[JudgedCheckKind, NonNullable<AgentRunSummary['scores'][JudgedCheckKind]>]>) out.push(`  ${SCORE_NAMES[k]}: ${pct(v.avg)} average, ${v.passed}/${v.n} checks passed`);
  for (const g of s.gates) if (!g.ok) out.push(`  ✗ Gate missed: ${g.name} ${g.actual} (needs ${g.name.includes('time') ? '≤' : '≥'} ${g.threshold})`);
  return out;
}

const esc = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]!)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

export function agentJunit(name: string, cases: AgentCaseResult[], ms: number): string {
  const failures = cases.filter((c) => c.outcome === 'failed').length, errors = cases.filter((c) => c.outcome === 'error').length;
  const body = cases.map((c) => {
    const time = (c.attempts.reduce((a, b) => a + b.durationMs, 0) / 1000).toFixed(3);
    const bad = c.attempts.find((a) => !a.passed);
    const detail = bad ? (bad.error ?? bad.turns.flatMap((t) => t.checks.filter((k) => !k.ok).map((k) => `${t.user}\n  ${k.label}: ${k.actual ?? ''}`)).join('\n')) : '';
    const inner = c.outcome === 'error' ? `<error message="${esc((bad?.error ?? 'error').slice(0, 300))}"/>` : c.outcome === 'failed' ? `<failure message="${esc(`${c.attempts.filter((a) => a.passed).length}/${c.attempts.length} runs passed`)}">${esc(detail)}</failure>` : '';
    return `    <testcase classname="${esc(c.category ?? 'agent')}" name="${esc(c.name)}" time="${time}">${inner}</testcase>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="${esc(name)}" tests="${cases.length}" failures="${failures}" errors="${errors}" time="${(ms / 1000).toFixed(3)}">\n${body}\n  </testsuite>\n</testsuites>\n`;
}
