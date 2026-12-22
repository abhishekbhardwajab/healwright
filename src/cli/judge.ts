import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AiModel } from '../ai/types.js';
import { aiFromEnv } from '../ai/config.js';
import { juryFromEnv } from '../ai/jury-config.js';
import { makeJudge } from '../agentqa/judge.js';
import { makeJuryJudge, type JuryOptions } from '../agentqa/jury.js';
import { calibrate, parseLabelledSet, reportMarkdown, type Setup } from '../agentqa/calibrate.js';
import { CALIBRATION_SET } from '../agentqa/calibration-set.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv; ai?: AiModel | null }

export class JudgeConfigError extends Error {}

export const JUDGE_EVAL_HELP = `healwright judge-eval: compare AI judging setups on labelled transcripts

Runs one judge, the jury (majority vote) and the jury with its chair over
transcripts a person labelled pass or fail, and prints how often each agrees
with the labels, how many failing replies it passed, how many it held for a
person, and how many model calls it made.

Usage:
  healwright judge-eval [--set labelled.json] [--json out.json] [--md out.md]
  healwright judge-eval --export-set healwright-labelled.json

Options:
  --set <file>         Your own labelled transcripts (JSON array; see --export-set for the shape).
                       Default: healwright's built-in 100 (HR assistant, 28 hard cases)
  --export-set <file>  Write the built-in set to a file to relabel or extend, and exit
  --json <file>        Full report as JSON
  --md <file>          Report as a Markdown table
  --concurrency <n>    Transcripts judged at once (default 4)

Models come from the environment, as for the studio:
  AI_PROVIDER / AI_MODEL / AI_API_KEY …   the single judge (docs/AI-PROVIDERS.md)
  AI_JUDGING=jury+escalate                 turn the jury on
  AI_JURORS=default,openai:<model>,gemini:<model>
  AI_JURY_CHAIR=anthropic:<model>
Without any model only the rule-based scorer runs.`;

/** The judge for \`healwright agent-test\`: the environment's jury when AI_JUDGING is set, else one judge. */
export function cliJudge(io: Io): { judge: ReturnType<typeof makeJudge>['judge']; name: string } {
  const model = io.ai === undefined ? aiFromEnv(io.env) : io.ai ?? undefined;
  if (io.ai !== undefined) return makeJudge(model);
  let jury: Omit<JuryOptions, 'random'> | undefined;
  try { jury = juryFromEnv(io.env, model); } catch (e) { io.err(`AI jury is off: ${(e as Error).message}`); }
  return jury ? makeJuryJudge(jury) : makeJudge(model);
}

export async function judgeEvalCmd(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { set: { type: 'string' }, 'export-set': { type: 'string' }, json: { type: 'string' }, md: { type: 'string' }, concurrency: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false });
  if (values.help) { io.out(JUDGE_EVAL_HELP); return 0; }
  const at = (f: string) => path.resolve(io.cwd, f);
  if (values['export-set']) {
    writeFileSync(at(values['export-set']), JSON.stringify(CALIBRATION_SET, null, 2));
    io.out(`Wrote ${CALIBRATION_SET.length} labelled transcripts to ${values['export-set']}`);
    return 0;
  }
  let set: ReturnType<typeof parseLabelledSet> | undefined;
  if (values.set) {
    try { set = parseLabelledSet(JSON.parse(readFileSync(at(values.set), 'utf8'))); } catch (e) { throw new JudgeConfigError(`--set ${values.set}: ${(e as Error).message}`); }
  }
  const model = io.ai === undefined ? aiFromEnv(io.env, (m) => io.err(m)) : io.ai ?? undefined;
  let jury: Omit<JuryOptions, 'random'> | undefined;
  if (io.ai === undefined) {
    try { jury = juryFromEnv(io.env, model); } catch (e) { throw new JudgeConfigError((e as Error).message); }
  }
  const setups: Setup[] = [{ name: 'rules only (no AI)', make: () => makeJudge(undefined) }];
  if (model) setups.push({ name: 'single judge', make: (count) => makeJudge(count(model)) });
  if (jury) {
    const o = jury;
    setups.push({ name: `jury of ${o.jurors.length} (majority)`, make: (count) => makeJuryJudge({ ...o, mode: 'jury', jurors: o.jurors.map(count), chair: undefined, maxCalls: undefined }) });
    if (o.chair) setups.push({ name: `jury of ${o.jurors.length} + chair`, make: (count) => makeJuryJudge({ ...o, mode: 'jury+escalate', jurors: o.jurors.map(count), chair: count(o.chair!), maxCalls: undefined }) });
  }
  if (!model) io.err('No AI model in the environment: only the rule-based scorer runs. Set AI_PROVIDER/AI_MODEL/AI_API_KEY (and AI_JUDGING, AI_JURORS, AI_JURY_CHAIR for the jury).');
  io.err(`Judging ${set?.length ?? CALIBRATION_SET.length} transcripts with: ${setups.map((s) => s.name).join(', ')}…`);
  const report = await calibrate(setups, { set, setName: values.set ? path.basename(values.set) : undefined, concurrency: values.concurrency ? Math.max(1, Math.min(16, Number(values.concurrency) || 4)) : undefined });
  const md = reportMarkdown(report);
  io.out(md);
  if (values.json) writeFileSync(at(values.json), JSON.stringify(report, null, 2));
  if (values.md) writeFileSync(at(values.md), `# Judge comparison\n\n${md}\n`);
  return 0;
}
