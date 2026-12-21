import { newId } from '../model/actions.js';
import type { AiModel, PlanRequest, PlanResponse } from '../ai/types.js';
import { AiUnavailableError } from '../ai/types.js';
import { boundaryValues, describeLimit, extractLimits, extractRequirements } from './text.js';
import { suggestDomains } from './domains.js';
import {
  CASE_TYPES, riskLevel,
  type CaseType, type DomainPack, type Limit, type PlanCase, type PlanInputs, type PlanRisk, type Priority, type Requirement, type SourceDoc, type TestPlan,
} from './types.js';

/** Per-document and total character budgets for what the model is shown (about 100k tokens in all). */
export const DOC_CHAR_BUDGET = 120_000;
export const TOTAL_CHAR_BUDGET = 400_000;
export const DEFAULT_MAX_CASES = 60;

export interface PlanContext {
  docs: SourceDoc[];
  /** Every pack the workspace can use (built-in and custom). */
  packs: DomainPack[];
  inputs: PlanInputs;
  name: string;
  existingTests: Array<{ id: string; name: string }>;
}

export interface Gathered {
  requirements: Requirement[];
  limits: Limit[];
  domains: DomainPack[];
  /** Domains picked automatically because none were chosen. */
  autoDomains: boolean;
  types: CaseType[];
  maxCases: number;
}

/** What every planner starts from: the statements, limits and domain packs for this plan. */
export function gather(ctx: PlanContext): Gathered {
  const requirements: Requirement[] = [];
  const limits: Limit[] = [];
  ctx.docs.forEach((d, i) => {
    requirements.push(...extractRequirements(d, `D${i + 1}`));
    limits.push(...extractLimits(d));
  });
  let domains = ctx.inputs.domainIds.map((id) => ctx.packs.find((p) => p.id === id)).filter((p): p is DomainPack => !!p);
  const autoDomains = domains.length === 0;
  if (autoDomains) {
    const text = ctx.docs.map((d) => d.text).join('\n') + '\n' + (ctx.inputs.focus ?? '');
    const picked = suggestDomains(text, ctx.packs, 2).map((s) => ctx.packs.find((p) => p.id === s.id)!);
    domains = [...picked, ...ctx.packs.filter((p) => p.id === 'web-baseline')];
  }
  const types = ctx.inputs.types.length ? CASE_TYPES.filter((t) => ctx.inputs.types.includes(t)) : [...CASE_TYPES];
  const maxCases = Math.min(Math.max(ctx.inputs.maxCases ?? DEFAULT_MAX_CASES, 5), 200);
  return { requirements, limits, domains, autoDomains, types, maxCases };
}

/** Crude stemming so "charged", "charges" and "charge" meet. */
const stem = (w: string) => w.replace(/(ing|ed|es|s|er|ly)$/, '').replace(/e$/, '');
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z]{4,}/g) ?? []).map(stem));
const STOP = new Set(['must', 'shall', 'should', 'will', 'with', 'that', 'this', 'from', 'when', 'have', 'into', 'their', 'there', 'than', 'each', 'every', 'only', 'user', 'system', 'data', 'record', 'able', 'after', 'before', 'which', 'where', 'other', 'case', 'same', 'can', 'not', 'one', 'any', 'all', 'shown', 'show', 'open', 'clear', 'valid', 'check', 'new'].map(stem));
const overlap = (a: Set<string>, b: Set<string>) => { let n = 0; for (const w of a) if (!STOP.has(w) && b.has(w)) n++; return n; };
const clamp = (n: number) => Math.min(5, Math.max(1, Math.round(Number(n) || 1)));
const short = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s);
const priorityFor = (score: number): Priority => (score >= 20 ? 'P0' : score >= 12 ? 'P1' : score >= 6 ? 'P2' : 'P3');
const RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** Ids and keys, sorted by priority then type order. */
function finishCases(cases: Omit<PlanCase, 'id' | 'key'>[], max: number): PlanCase[] {
  const order = (t: CaseType) => CASE_TYPES.indexOf(t);
  const sorted = [...cases].sort((a, b) => RANK[a.priority] - RANK[b.priority] || order(a.type) - order(b.type));
  // Keep the budget, but never drop a whole requested type: take each type's best case first.
  const keep: typeof cases = [];
  const seenType = new Set<CaseType>();
  for (const c of sorted) if (!seenType.has(c.type)) { seenType.add(c.type); keep.push(c); }
  for (const c of sorted) if (keep.length < max && !keep.includes(c)) keep.push(c);
  keep.sort((a, b) => order(a.type) - order(b.type) || RANK[a.priority] - RANK[b.priority]);
  return keep.slice(0, Math.max(max, seenType.size)).map((c, i) => ({ ...c, id: newId('case'), key: `TC-${String(i + 1).padStart(3, '0')}` }));
}

function finishRisks(risks: Array<Omit<PlanRisk, 'score' | 'level'>>): PlanRisk[] {
  return risks
    .map((r) => { const likelihood = clamp(r.likelihood); const impact = clamp(r.impact); const score = likelihood * impact; return { ...r, likelihood, impact, score, level: riskLevel(score) }; })
    .sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// Rule-based planner (no AI): deterministic, explainable, always available.
// ---------------------------------------------------------------------------
export function rulePlan(ctx: PlanContext, g: Gathered): Pick<TestPlan, 'summary' | 'scope' | 'strategy' | 'risks' | 'cases' | 'questions'> {
  const allText = (ctx.docs.map((d) => d.text).join('\n') + '\n' + (ctx.inputs.focus ?? '')).toLowerCase();
  const docWords = words(allText);
  const hasDocs = ctx.docs.some((d) => d.text.trim().length > 0);
  /** How many of a text's meaningful words the documents also use. */
  const relevance = (t: string) => { let n = 0; for (const w of words(t)) if (!STOP.has(w) && w.length >= 4 && docWords.has(w)) n++; return n; };
  const want = new Set(g.types);

  // Risks: the domain's typical risks, likelier when the documents talk about that area.
  const rawRisks: Array<Omit<PlanRisk, 'score' | 'level'>> = [];
  for (const p of g.domains) for (const r of p.risks) {
    const rw = words(`${r.area} ${r.description}`);
    const reqIds = g.requirements.filter((q) => overlap(words(q.text), rw) >= 2).map((q) => q.id).slice(0, 12);
    // The documents talk about it: likelier. They never do: a generic risk, less likely here.
    const rel = relevance(`${r.area} ${r.description}`);
    const shift = !hasDocs || p.id === 'web-baseline' ? 0 : reqIds.length || rel >= 3 ? 1 : rel === 0 ? -2 : -1;
    rawRisks.push({ id: '', area: `${r.area} (${p.name})`, description: r.description, likelihood: r.likelihood + shift, impact: r.impact, mitigation: r.mitigation ?? '', requirementIds: reqIds });
  }
  const vague = g.requirements.filter((r) => r.vague);
  if (vague.length) rawRisks.push({ id: '', area: 'Requirements quality', description: `${vague.length} requirement(s) are worded too vaguely to test, so pass/fail will be argued later`, likelihood: 4, impact: 3, mitigation: 'Raise the questions below before test execution; agree measurable criteria', requirementIds: vague.map((v) => v.id).slice(0, 12) });
  const impl = ctx.docs.filter((d) => d.kind === 'implementation');
  if (impl.length) rawRisks.push({ id: '', area: 'Change impact', description: `Implementation notes (${impl.map((d) => d.title).join(', ')}) describe changed code paths that existing behaviour depends on`, likelihood: 4, impact: 4, mitigation: 'Regression cases around every changed component; run the existing suite', requirementIds: g.requirements.filter((r) => impl.some((d) => d.id === r.docId)).map((r) => r.id).slice(0, 12) });
  const risks = finishRisks(rawRisks).map((r, i) => ({ ...r, id: `R${i + 1}` }));
  const riskFor = (text: string, reqIds: string[] = []) => {
    const w = words(text);
    return risks.filter((r) => reqIds.some((id) => r.requirementIds.includes(id)) || overlap(w, words(`${r.area} ${r.description} ${r.mitigation}`)) >= 2).map((r) => r.id).slice(0, 3);
  };
  const scoreOf = (ids: string[]) => Math.max(0, ...ids.map((id) => risks.find((r) => r.id === id)?.score ?? 0));

  const cases: Omit<PlanCase, 'id' | 'key'>[] = [];
  /** Risk score of cases whose priority comes from risk (not set by a knowledge pack). */
  const ranked = new Map<Omit<PlanCase, 'id' | 'key'>, number>();
  const add = (c: Partial<Omit<PlanCase, 'id' | 'key'>> & Pick<PlanCase, 'type' | 'title' | 'origin'>) => {
    if (!want.has(c.type)) return;
    if (cases.some((x) => x.title.toLowerCase() === c.title.toLowerCase())) return;
    const riskIds = c.riskIds ?? riskFor(`${c.title} ${c.objective ?? ''} ${(c.steps ?? []).map((x) => x.action).join(' ')}`, c.requirementIds);
    const item = {
      objective: c.title, preconditions: [], steps: [], testData: '', tags: [], automation: 'automate' as const, status: 'draft' as const, requirementIds: [],
      ...c, riskIds, priority: c.priority ?? priorityFor(scoreOf(riskIds)),
    };
    cases.push(item);
    if (!c.priority) ranked.set(item, scoreOf(riskIds) + (c.requirementIds?.length ? 1 : 0) + (c.type === 'boundary' || c.type === 'negative' ? 0.5 : 0));
  };
  const appStep = ctx.inputs.appUrl ? `Open ${ctx.inputs.appUrl}` : 'Open the application';

  // Standard cases from the domain packs: the baseline always, the rest when the documents touch the same ground.
  for (const p of g.domains) for (const dc of p.cases) {
    if (hasDocs && p.id !== 'web-baseline' && relevance(`${dc.title} ${(dc.steps ?? []).join(' ')} ${dc.expected ?? ''}`) < 2) continue;
    add({
      type: dc.type, title: dc.title, origin: 'domain', priority: dc.priority, tags: [p.id, ...(dc.tags ?? [])],
      steps: (dc.steps ?? []).map((s, i, all) => ({ action: s, expected: i === all.length - 1 ? dc.expected ?? 'Behaves as described' : 'Done without errors' })),
      objective: dc.expected ? `${dc.title}. Expected: ${dc.expected}` : dc.title,
    });
  }
  // Workflows the packs list become end-to-end journeys when no case covers them yet.
  for (const p of g.domains) for (const w of p.workflows) {
    if (p.id === 'web-baseline' || (hasDocs && relevance(w) < 2)) continue;
    if (cases.some((c) => overlap(words(c.title), words(w)) >= 2)) continue;
    add({ type: 'e2e', title: `Complete workflow: ${w}`, origin: 'domain', tags: [p.id], steps: [{ action: appStep, expected: 'Signed in as a user who may do this' }, { action: `Carry out "${w}" from start to finish with valid data`, expected: 'Each step succeeds; confirmation shown' }, { action: 'Check the resulting records, balances, notifications and audit entries', expected: 'All of them reflect the completed workflow exactly once' }] });
  }

  // One functional case per clear requirement; negatives for prohibitions.
  for (const r of g.requirements) {
    const where = r.section ?? r.docTitle;
    const reqIds = [r.id];
    const fromImpl = impl.some((d) => d.id === r.docId);
    const base = { requirementIds: reqIds, origin: 'rules' as const, tags: [r.docTitle] };
    if (r.vague) {
      add({ ...base, type: 'functional', title: `Clarify and verify: ${short(r.text)}`, automation: 'manual', preconditions: ['Measurable acceptance criteria agreed (see questions)'], steps: [{ action: `Exercise the behaviour in "${where}"`, expected: r.text }], objective: `Blocked until ${r.vague}` });
      continue;
    }
    add({ ...base, type: fromImpl ? 'regression' : 'functional', title: `${fromImpl ? 'Changed behaviour' : 'Verify'}: ${short(r.text)}`,
      steps: [{ action: `${appStep} and go to "${where}"`, expected: 'The area is available to an authorised user' }, { action: 'Do what the requirement describes, with valid data', expected: r.text }, { action: 'Reload and check stored data, messages and audit entries', expected: 'The result persists and is recorded' }] });
    if (/\b(must not|shall not|cannot|can't|may not|not allowed|only|reject|invalid|required|mandatory|unique|prevent|block|deny|refuse)\b/i.test(r.text)) {
      add({ ...base, type: 'negative', title: `Violation is refused: ${short(r.text, 80)}`,
        steps: [{ action: `Go to "${where}"`, expected: 'Ready' }, { action: 'Try to break the rule (missing, duplicate, out-of-range or unauthorised input)', expected: 'Refused with a clear message' }, { action: 'Check nothing was saved or changed', expected: 'Data unchanged; attempt logged where auditing applies' }] });
    }
  }

  // Boundary value analysis for every limit found.
  for (const l of g.limits) {
    const vals = boundaryValues(l);
    if (!vals.length) continue;
    const unit = l.unit && !/^[$€£₹]$/.test(l.unit) ? ` ${l.unit}` : '';
    const cur = l.unit && /^[$€£₹]$/.test(l.unit) ? l.unit : '';
    add({
      type: 'boundary', title: `Boundaries of ${l.field} (${describeLimit(l).replace(/^[^:]+:\s*/, '')})`, origin: 'boundary',
      requirementIds: g.requirements.filter((r) => r.docId === l.docId && l.sentence.includes(r.text.replace(/^(REQ|FR|NFR|BR|US|AC)[-_ ]?\d+\S*\s*/i, '').slice(0, 30))).map((r) => r.id).slice(0, 3),
      testData: vals.map((v) => `${cur}${v.value}${unit} → ${v.valid ? 'accepted' : 'rejected'} (${v.label})`).join('; '),
      steps: vals.map((v) => ({ action: `Enter ${l.field} = ${cur}${v.value}${unit} and submit`, expected: v.valid ? 'Accepted and saved' : 'Rejected with a message naming the allowed range; nothing saved' })),
      objective: `Source: "${short(l.sentence, 160)}"`,
      tags: ['bva'],
    });
  }

  // Domain boundary hotspots the documents did not quantify.
  for (const p of g.domains) for (const b of p.boundaries.slice(0, 3)) {
    if (hasDocs && p.id !== 'web-baseline' && relevance(b) < 2) continue;
    add({ type: 'boundary', title: `Boundary: ${b}`, origin: 'domain', tags: [p.id], automation: 'manual', steps: [{ action: `Find the configured limit for "${b}"`, expected: 'Limit is documented' }, { action: 'Test just below, at and just above it', expected: 'Allowed values pass; the first value past the limit is refused' }] });
  }

  // Existing tests are the regression suite already: list them so the plan says what to rerun.
  for (const t of ctx.existingTests.slice(0, 20)) {
    add({ type: 'regression', title: `Rerun existing test: ${t.name}`, origin: 'rules', testId: t.id, priority: 'P2', tags: ['existing'], steps: [{ action: `Run the healwright test "${t.name}"`, expected: 'Passes (or the failure is explained by an intended change)' }] });
  }
  if (want.has('sanity') && ctx.inputs.focus) {
    add({ type: 'sanity', title: `The changed area opens: ${short(ctx.inputs.focus, 70)}`, origin: 'rules', priority: 'P0', steps: [{ action: appStep, expected: 'Loads' }, { action: `Navigate to the area of "${ctx.inputs.focus}"`, expected: 'Opens without errors' }] });
  }

  const questions: string[] = [];
  for (const r of vague) questions.push(`${r.id} "${short(r.text, 140)}": ${r.vague}. What is the measurable acceptance criterion?`);
  // A quantity with only one end stated is a classic gap (time limits and money thresholds usually are one-sided on purpose).
  for (const l of g.limits.filter((x) => !x.unit || /^(units?|items?|products?|records?|rows?|seats?|users?|characters)$/.test(x.unit))) {
    const u = l.unit ? ` ${l.unit}` : '';
    if (l.min !== undefined && l.min > 0 && l.max === undefined) questions.push(`"${l.field}" has a minimum (${l.min}${u}) but no maximum. What is the largest value allowed?`);
    if (l.max !== undefined && l.min === undefined && l.unit !== 'characters') questions.push(`"${l.field}" has a maximum (${l.max}${u}) but no minimum. Is zero allowed?`);
  }
  if (!g.requirements.length) questions.push('No testable statements ("must", "shall", acceptance criteria) were found in the documents. Are there acceptance criteria for this release?');

  // Priority by rank, not by threshold: when everything touches a high risk, still only the top fifth is P0.
  const order = [...ranked.entries()].sort((a, b) => b[1] - a[1]);
  order.forEach(([c, score], i) => {
    const q = i / Math.max(order.length, 1);
    const byRank: Priority = q < 0.2 ? 'P0' : q < 0.5 ? 'P1' : q < 0.8 ? 'P2' : 'P3';
    const byScore = priorityFor(score);
    c.priority = RANK[byRank] > RANK[byScore] ? byRank : byScore;
  });
  const finished = finishCases(cases, g.maxCases);
  const high = risks.filter((r) => r.level === 'high');
  const summary = [
    `${ctx.name}: ${finished.length} test cases across ${new Set(finished.map((c) => c.type)).size} test types, drawn from ${ctx.docs.length} document(s), ${g.requirements.length} requirement(s), ${g.limits.length} limit(s) and the ${g.domains.map((d) => d.name).join(', ')} knowledge pack(s).`,
    high.length ? `Highest risks: ${high.slice(0, 3).map((r) => r.area.replace(/ \(.*\)$/, '').toLowerCase()).join(', ')}. Test these first.` : 'No high risks were identified; still confirm the risk list with the team.',
    'This is a rule-based draft made without AI: review the steps and add the detail only someone who knows the product can give.',
  ].join(' ');
  return {
    summary,
    scope: {
      inScope: [...new Set([...(ctx.inputs.focus ? [ctx.inputs.focus] : []), ...ctx.docs.map((d) => d.title), ...g.domains.flatMap((d) => d.workflows.slice(0, 3))])].slice(0, 12),
      outOfScope: ['Performance and load testing (needs its own plan)', 'Third-party systems beyond their interfaces'],
    },
    strategy: {
      approach: `Risk-based: P0 cases cover the high risks and run first on every build (sanity, then smoke). Functional, boundary and negative cases follow by priority; regression cases rerun existing tests around changed areas. Cases marked "automate" become healwright tests; the rest are run by hand.`,
      entryCriteria: ['Build deployed to the test environment', 'Sanity cases pass', 'Test data and accounts for each role available', 'Open questions answered or accepted as risks'],
      exitCriteria: ['All P0 and P1 cases executed; P0 all pass', 'No open critical or high defects', 'Every high risk covered by at least one passing case', 'Remaining failures accepted by the product owner'],
    },
    risks, cases: finished, questions,
  };
}

// ---------------------------------------------------------------------------
// AI planner
// ---------------------------------------------------------------------------
export function buildPlanRequest(ctx: PlanContext, g: Gathered): { request: PlanRequest; notes: string[] } {
  const notes: string[] = [];
  let budget = TOTAL_CHAR_BUDGET;
  const documents = ctx.docs.map((d, i) => {
    const cap = Math.min(DOC_CHAR_BUDGET, Math.max(budget, 0));
    const text = d.text.length > cap ? d.text.slice(0, cap) : d.text;
    budget -= text.length;
    if (text.length < d.text.length) notes.push(`"${d.title}" is long: the AI read the first ${Math.round(text.length / 1000)}k of ${Math.round(d.text.length / 1000)}k characters. All of its requirements and limits were still extracted and passed on.`);
    return { id: `D${i + 1}`, title: d.title, kind: d.kind, text, truncated: text.length < d.text.length || undefined };
  });
  return {
    notes,
    request: {
      goal: { name: ctx.name, focus: ctx.inputs.focus, release: ctx.inputs.release, appUrl: ctx.inputs.appUrl, types: g.types, maxCases: g.maxCases },
      documents,
      requirements: g.requirements.map((r) => ({ id: r.id, text: r.text, doc: r.docTitle, section: r.section, vague: r.vague })),
      limits: g.limits.map((l) => ({ field: l.field, rule: describeLimit(l), sentence: l.sentence })),
      domains: g.domains.map((p) => ({
        name: p.name, summary: p.summary, workflows: p.workflows, rules: p.rules, regulations: p.regulations,
        risks: p.risks.map((r) => `${r.area}: ${r.description} (likelihood ${r.likelihood}, impact ${r.impact})`),
        boundaries: p.boundaries, standardCases: p.cases.map((c) => `[${c.type}] ${c.title}`),
      })),
      existingTests: ctx.existingTests.map((t) => t.name).slice(0, 200),
    },
  };
}

/** Validates and normalises the model's plan: known ids only, scores computed here, budget enforced. */
export function fromAi(res: PlanResponse, g: Gathered, existingTests: Array<{ id: string; name: string }>): Pick<TestPlan, 'summary' | 'scope' | 'strategy' | 'risks' | 'cases' | 'questions'> {
  const reqIds = new Set(g.requirements.map((r) => r.id));
  const idMap = new Map<string, string>();
  const risks = finishRisks(res.risks.map((r) => ({ ...r, requirementIds: r.requirementIds.filter((id) => reqIds.has(id)) })))
    .map((r, i) => { idMap.set(r.id, `R${i + 1}`); return { ...r, id: `R${i + 1}` }; });
  const want = new Set(g.types);
  const byName = new Map(existingTests.map((t) => [t.name.toLowerCase(), t.id]));
  const cases = finishCases(res.cases.filter((c) => want.has(c.type) && c.title.trim()).map((c) => ({
    type: c.type, title: c.title.trim(), objective: c.objective, priority: c.priority,
    riskIds: c.riskIds.map((id) => idMap.get(id)).filter((x): x is string => !!x),
    requirementIds: c.requirementIds.filter((id) => reqIds.has(id)),
    preconditions: c.preconditions, steps: c.steps.filter((s) => s.action.trim()), testData: c.testData, tags: c.tags, automation: c.automation,
    origin: 'ai' as const, status: 'draft' as const,
    testId: c.type === 'regression' ? c.tags.map((t) => byName.get(t.toLowerCase())).find(Boolean) : undefined,
  })), g.maxCases);
  return {
    summary: res.summary,
    scope: { inScope: res.inScope, outOfScope: res.outOfScope },
    strategy: { approach: res.approach, entryCriteria: res.entryCriteria, exitCriteria: res.exitCriteria },
    risks, cases, questions: res.questions,
  };
}

export interface GenerateOptions { ai?: AiModel; useAi: boolean; workspaceId: string; userId: string }

/** Makes a plan: with the AI when asked and available, else (or when it fails) with the rules. */
export async function generatePlan(ctx: PlanContext, o: GenerateOptions): Promise<TestPlan> {
  const g = gather(ctx);
  const notes: string[] = [];
  if (g.autoDomains && g.domains.length) notes.push(`Domain knowledge picked from the documents: ${g.domains.map((d) => d.name).join(', ')}. Choose packs yourself to change this.`);
  const scanned = ctx.docs.filter((d) => d.origin === 'pdf' && d.text.trim().length < 200);
  for (const d of scanned) notes.push(`"${d.title}" has almost no text. If it is a scanned PDF, run it through OCR first or paste its text.`);
  const started = Date.now();
  let body: ReturnType<typeof rulePlan> | undefined;
  let generator: TestPlan['generator'] = { kind: 'rules' };
  if (o.useAi && o.ai?.plan) {
    const { request, notes: n } = buildPlanRequest(ctx, g);
    try {
      body = fromAi(await o.ai.plan(request), g, ctx.existingTests);
      generator = { kind: 'ai', model: o.ai.name };
      notes.push(...n);
    } catch (e) {
      if (!(e instanceof AiUnavailableError)) throw e;
      notes.push(`The AI could not write this plan (${e.message}), so this is the rule-based draft. Generate again once the AI is available.`);
    }
  } else if (o.useAi) {
    notes.push('AI is not set up for this workspace (choose a model on the AI model page, or start the studio with an AI provider key), so this is the rule-based draft.');
  }
  body ??= rulePlan(ctx, g);
  generator.ms = Date.now() - started;
  const now = Date.now();
  return {
    id: newId('plan'), workspaceId: o.workspaceId, name: ctx.name, createdAt: now, createdBy: o.userId, updatedAt: now,
    generator, inputs: { ...ctx.inputs, types: g.types, maxCases: g.maxCases, domainIds: g.domains.map((d) => d.id) },
    requirements: g.requirements, limits: g.limits, notes, ...body,
  };
}
