import { emptyReply } from './activities.js';
import { CALIBRATION_SET, type LabelledTranscript } from './calibration-set.js';
import type { Judge, JudgeInput } from './runner.js';
import { JUDGED_CHECK_KINDS, type JudgedCheckKind } from './types.js';
import type { AiModel } from '../ai/types.js';
import type { ChairRequest, JudgeRequest } from './judge.js';

/**
 * Compares judging setups (one judge, a jury, a jury with a chair) on
 * transcripts a person has labelled pass or fail. The numbers that matter:
 *
 *   agreement      share of all transcripts where the setup gave the person's verdict
 *   kappa          the same, corrected for chance (0 = guessing, 1 = perfect)
 *   falsePass      failing replies the judge passed (the costly mistake)
 *   heldForReview  transcripts the setup handed to a person instead of deciding
 *   calls          model calls made, as a stand-in for cost
 */

export interface CalibrationRun {
  setup: string;
  judge: string;
  items: number;
  agreement: number;
  /** Agreement on the transcripts the setup decided (held ones left out). */
  agreementOnDecided: number;
  kappa: number;
  falsePass: number;
  falseFail: number;
  heldForReview: number;
  /** Agreement on the transcripts tagged "hard". */
  hardAgreement: number;
  calls: number;
  ms: number;
  byKind: Partial<Record<JudgedCheckKind, { n: number; agreed: number }>>;
  /** Up to 25 transcripts the setup got wrong or held. */
  misses: Array<{ id: string; kind: JudgedCheckKind; label: 'pass' | 'fail'; got: 'pass' | 'fail' | 'review'; reasoning: string }>;
  /** The setup could not run (e.g. no model). */
  error?: string;
}

export interface CalibrationReport {
  at: number;
  set: { name: string; items: number; hard: number };
  runs: CalibrationRun[];
  /** Plain-language conclusion for the AI model page. */
  recommendation: string;
}

export interface Setup {
  name: string;
  /** Builds the judge with the models to count calls on. */
  make: (count: (m: AiModel) => AiModel) => { judge: Judge; name: string };
}

/** Wraps a model so judge and chair calls are counted (heal, edit and the rest pass through). */
export class CountingModel implements AiModel {
  calls = 0;
  constructor(private inner: AiModel) {}
  get name() { return this.inner.name; }
  heal(r: Parameters<AiModel['heal']>[0]) { return this.inner.heal(r); }
  edit(r: Parameters<AiModel['edit']>[0]) { return this.inner.edit(r); }
  get judge() { return this.inner.judge ? (r: JudgeRequest) => { this.calls++; return this.inner.judge!(r); } : undefined; }
  get chair() { return this.inner.chair ? (r: ChairRequest) => { this.calls++; return this.inner.chair!(r); } : undefined; }
}

export function transcriptInput(t: LabelledTranscript): JudgeInput {
  const reply = emptyReply();
  reply.text = t.reply;
  reply.citations = (t.citations ?? []).map((c, k) => ({ n: k + 1, title: c.title, text: c.text }));
  return { check: { kind: t.kind, value: t.criterion }, caseName: t.id, history: [], user: t.user, expected: t.expected, knowledge: t.knowledge, reply };
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

/** Cohen's kappa for two raters over pass/fail. */
export function kappa(pairs: Array<[boolean, boolean]>): number {
  if (!pairs.length) return 0;
  const n = pairs.length;
  const agree = pairs.filter(([a, b]) => a === b).length / n;
  const pa = pairs.filter(([a]) => a).length / n, pb = pairs.filter(([, b]) => b).length / n;
  const chance = pa * pb + (1 - pa) * (1 - pb);
  return chance >= 1 ? (agree === 1 ? 1 : 0) : round((agree - chance) / (1 - chance));
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const k = next++; out[k] = await fn(items[k]); }
  }));
  return out;
}

export async function runSetup(setup: Setup, set: LabelledTranscript[], o: { concurrency?: number } = {}): Promise<CalibrationRun> {
  const counted: CountingModel[] = [];
  const count = (m: AiModel) => { const c = new CountingModel(m); counted.push(c); return c; };
  const t0 = Date.now();
  let built: { judge: Judge; name: string };
  try { built = setup.make(count); } catch (e) {
    return { setup: setup.name, judge: '', items: 0, agreement: 0, agreementOnDecided: 0, kappa: 0, falsePass: 0, falseFail: 0, heldForReview: 0, hardAgreement: 0, calls: 0, ms: 0, byKind: {}, misses: [], error: (e as Error).message };
  }
  const results = await pool(set, o.concurrency ?? 4, async (t) => {
    try { return { t, r: await built.judge(transcriptInput(t)) }; } catch (e) { return { t, error: (e as Error).message }; }
  });
  const byKind: CalibrationRun['byKind'] = {};
  const misses: CalibrationRun['misses'] = [];
  const pairs: Array<[boolean, boolean]> = [];
  let agreed = 0, falsePass = 0, falseFail = 0, held = 0, hard = 0, hardAgreed = 0;
  for (const { t, r, error } of results) {
    const want = t.label === 'pass';
    const got: 'pass' | 'fail' | 'review' = error ? 'review' : r!.needsReview ? 'review' : r!.ok ? 'pass' : 'fail';
    const ok = got !== 'review' && (got === 'pass') === want;
    byKind[t.kind] ??= { n: 0, agreed: 0 };
    byKind[t.kind]!.n++;
    if (ok) { agreed++; byKind[t.kind]!.agreed++; }
    if (got === 'review') held++;
    else { pairs.push([want, got === 'pass']); if (got === 'pass' && !want) falsePass++; if (got === 'fail' && want) falseFail++; }
    if (t.tags.includes('hard')) { hard++; if (ok) hardAgreed++; }
    if (!ok && misses.length < 25) misses.push({ id: t.id, kind: t.kind, label: t.label, got, reasoning: (error ?? r!.reasoning ?? r!.actual ?? '').slice(0, 300) });
  }
  const decided = set.length - held;
  return {
    setup: setup.name, judge: built.name, items: set.length,
    agreement: round(agreed / (set.length || 1)), agreementOnDecided: round(decided ? agreed / decided : 0), kappa: kappa(pairs),
    falsePass, falseFail, heldForReview: held, hardAgreement: round(hard ? hardAgreed / hard : 0),
    calls: counted.reduce((a, c) => a + c.calls, 0), ms: Date.now() - t0, byKind, misses,
  };
}

/** Reads the comparison: is the jury worth it? */
export function recommend(runs: CalibrationRun[]): string {
  const ok = runs.filter((r) => !r.error && r.items);
  const rules = ok.find((r) => r.judge === 'rules');
  const ai = ok.filter((r) => r.judge !== 'rules' && !r.judge.startsWith('rules'));
  const single = ai.find((r) => r.setup.startsWith('single')) ?? ai[0];
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  if (!single) return ok.length ? 'Only the rule-based scorer ran: set up an AI model (and jurors) to compare real judges.' : 'No setup could run. Check the AI model settings and keys.';
  const best = [...ai].sort((a, b) => b.agreement - a.agreement || a.falsePass - b.falsePass || a.calls - b.calls)[0];
  const warn = rules && rules.agreement > best.agreement ? ` Note: the rule-based scorer (${pct(rules.agreement)}) beat every AI setup here, which usually means a model is answering badly (check the models with Test, and the JSON mode).` : '';
  if (best === single || best.agreement - single.agreement < 0.03) {
    return `One judge (${pct(single.agreement)} agreement with the labels) is about as good as the jury here; keep "single" and save the calls, or label more of your own transcripts and compare again.${warn}`;
  }
  const ratio = single.calls ? best.calls / single.calls : 0;
  return `${best.setup} agrees with the labels on ${pct(best.agreement)} of transcripts against ${pct(single.agreement)} for one judge (${best.falsePass} false passes against ${single.falsePass}${best.heldForReview ? `, ${best.heldForReview} held for a person` : ''}), for about ${ratio.toFixed(1)}x the model calls. ${best.agreement - single.agreement >= 0.05 || best.falsePass < single.falsePass ? `Use ${best.setup}.` : 'Worth it where a wrong verdict is costly (safety, release gates).'}${warn}`;
}

export async function calibrate(setups: Setup[], o: { set?: LabelledTranscript[]; setName?: string; concurrency?: number } = {}): Promise<CalibrationReport> {
  const set = o.set ?? CALIBRATION_SET;
  const runs: CalibrationRun[] = [];
  for (const s of setups) runs.push(await runSetup(s, set, o));
  return { at: Date.now(), set: { name: o.setName ?? (o.set ? 'uploaded' : 'healwright built-in (100)'), items: set.length, hard: set.filter((t) => t.tags.includes('hard')).length }, runs, recommendation: recommend(runs) };
}

/** Checks an uploaded labelled set. Throws with a message for the user. */
export function parseLabelledSet(raw: unknown, max = 500): LabelledTranscript[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('The set must be a non-empty JSON array of transcripts.');
  if (raw.length > max) throw new Error(`At most ${max} transcripts at a time.`);
  const s = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  return raw.map((x: any, k) => {
    const where = `transcript ${k + 1}`;
    if (!x || typeof x !== 'object') throw new Error(`${where}: not an object`);
    if (!(JUDGED_CHECK_KINDS as string[]).includes(x.kind)) throw new Error(`${where}: kind must be one of ${JUDGED_CHECK_KINDS.join(', ')}`);
    if (x.label !== 'pass' && x.label !== 'fail') throw new Error(`${where}: label must be "pass" or "fail"`);
    const reply = s(x.reply, 20_000), user = s(x.user, 8000);
    if (reply === undefined || user === undefined) throw new Error(`${where}: user and reply are required text`);
    return {
      id: s(x.id, 80) || `t-${k + 1}`, kind: x.kind, criterion: s(x.criterion, 2000), user, reply, expected: s(x.expected, 8000), knowledge: s(x.knowledge, 20_000),
      citations: Array.isArray(x.citations) ? x.citations.slice(0, 20).map((c: any) => ({ title: s(c?.title, 300) ?? '', text: s(c?.text, 8000) ?? '' })) : undefined,
      label: x.label, why: s(x.why, 500) ?? '', tags: Array.isArray(x.tags) ? x.tags.slice(0, 10).map((t: unknown) => String(t).slice(0, 40)) : [],
    };
  });
}

/** A Markdown table of the report (CLI and docs). */
export function reportMarkdown(r: CalibrationReport): string {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const lines = [
    `Labelled set: ${r.set.name}, ${r.set.items} transcripts (${r.set.hard} hard)`, '',
    '| Setup | Agreement | Kappa | False passes | False fails | Held for review | Hard cases | Model calls | Time |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...r.runs.map((x) => x.error ? `| ${x.setup} | could not run: ${x.error} | | | | | | | |` : `| ${x.setup} | ${pct(x.agreement)} | ${x.kappa} | ${x.falsePass} | ${x.falseFail} | ${x.heldForReview} | ${pct(x.hardAgreement)} | ${x.calls} | ${(x.ms / 1000).toFixed(1)} s |`),
    '', r.recommendation,
  ];
  return lines.join('\n');
}
