import { createHash } from 'node:crypto';
import { logsRecord } from '../logs/book.js';
import { cleanRunLogs } from '../logs/sanitize.js';
import { BROWSER_CHANNELS, BROWSER_NAMES, describeAction, type BrowserChannel, type BrowserName, type Execution, type HealProposal, type TestCase, type VisualResult } from '../model/actions.js';
import { selectorLabel } from '../selectors/locator.js';
import type { RunReport, TestRunResult } from '../ci/types.js';
import type { HealRecord, RunBatch, RunRecord, RunStepRecord, StepVisualRecord, RunA11yRecord } from './types.js';
import type { A11yReport } from '../a11y/types.js';
import { IMPACT_ORDER } from '../a11y/types.js';
import { TRIAGE_CATEGORIES, type Triage, type TriageCategory } from '../triage/types.js';
import { triageExecution } from '../triage/classify.js';

/** Bounds for an uploaded results.json, so one upload cannot bloat the store. */
export const UPLOAD_LIMITS = { tests: 2000, stepsPerTest: 500, healsPerTest: 200, text: 300, a11yRules: 100 } as const;

const clip = (s: unknown, n: number = UPLOAD_LIMITS.text) => (typeof s === 'string' ? (s.length > n ? s.slice(0, n - 1) + '…' : s) : undefined);
const firstLine = (s?: string) => clip(s?.split('\n')[0]);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const VISUAL_STATUSES = ['match', 'changed', 'new', 'updated', 'missing'] as const;
/** The part of a step's visual result that history keeps (no image paths, no AI prose). */
export function visualRecord(v: unknown): StepVisualRecord | undefined {
  const x = v as Partial<VisualResult> | undefined;
  if (!x || typeof x !== 'object' || !VISUAL_STATUSES.includes(x.status as never)) return undefined;
  return {
    status: x.status!,
    ...(typeof x.browser === 'string' ? { browser: clip(x.browser, 20) } : {}),
    ...(num(x.diffRatio) !== undefined ? { diffRatio: num(x.diffRatio) } : {}),
    ...(num(x.maxDiffRatio) !== undefined ? { maxDiffRatio: num(x.maxDiffRatio) } : {}),
    ...(x.sizeChanged ? { sizeChanged: true } : {}),
    ...(x.ai && (x.ai.verdict === 'noise' || x.ai.verdict === 'change') ? { ai: { verdict: x.ai.verdict, confidence: num(x.ai.confidence) ?? 0 } } : {}),
    ...(x.passedAsNoise ? { passedAsNoise: true } : {}),
    ...(x.approved ? { approved: true } : {}),
  };
}

function healRecord(h: HealProposal, stepName: string, extra: Partial<HealRecord> = {}): HealRecord {
  return {
    id: String(h.id),
    actionId: String(h.actionId),
    stepIndex: num(h.stepIndex) ?? 0,
    stepName: clip(stepName) ?? `Step ${(num(h.stepIndex) ?? 0) + 1}`,
    source: h.source === 'ai' ? 'ai' : 'fallback',
    status: h.status === 'accepted' || h.status === 'rejected' ? h.status : 'pending',
    confidence: num(h.confidence),
    model: clip(h.model, 80),
    locator: h.selectors?.[0] ? clip(safeLabel(h.selectors[0])) : undefined,
    riskFlags: Array.isArray(h.riskFlags) ? h.riskFlags.slice(0, 10).map((f) => clip(String(f), 120)!) : undefined,
    ...extra,
  };
}

/**
 * History copy of an accessibility report. Also used for uploads, so it
 * validates every field: an uploaded results.json is untrusted input.
 */
export function a11yRecord(raw: unknown): RunA11yRecord | undefined {
  const a = raw as Partial<A11yReport> | null;
  if (!a || typeof a !== 'object' || !Array.isArray(a.violations)) return undefined;
  const impact = (v: unknown) => (IMPACT_ORDER.includes(v as never) ? v as RunA11yRecord['rules'][number]['impact'] : 'moderate');
  const rules = a.violations.slice(0, UPLOAD_LIMITS.a11yRules).filter((v) => v && typeof v.id === 'string').map((v) => ({
    id: clip(v.id, 80)!,
    impact: impact(v.impact),
    help: clip(v.help) ?? v.id,
    wcag: (Array.isArray(v.wcag) ? v.wcag : []).filter((x) => typeof x === 'string' && /^\d\.\d\.\d{1,2}$/.test(x)).slice(0, 6),
    nodes: Math.max(0, Math.min(100_000, Math.round(num(v.nodeCount) ?? (Array.isArray(v.nodes) ? v.nodes.length : 0)))),
  }));
  const totals = { rules: rules.length, nodes: 0, critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const r of rules) { totals.nodes += r.nodes; totals[r.impact] += r.nodes; }
  return {
    standard: clip(typeof a.standardLabel === 'string' ? a.standardLabel : 'WCAG', 60)!,
    pages: Array.isArray(a.scans) ? Math.min(a.scans.length, 1000) : 0,
    ...(a.failed === true ? { failed: true } : {}),
    totals,
    rules,
  };
}

function safeLabel(sel: HealProposal['selectors'][number]): string | undefined {
  try { return selectorLabel(sel); } catch { return undefined; }
}

/**
 * A studio execution as a history record. Partial runs (one step, or "run from
 * here") and stopped runs are not history: they would skew pass rates.
 */
export function runFromExecution(e: Execution, t: Pick<TestCase, 'id' | 'name' | 'projectId' | 'actions'>, opts: { autoApplied?: Set<string>; earlier?: Execution[] } = {}): RunRecord | undefined {
  if (e.status !== 'passed' && e.status !== 'failed') return undefined;
  if (e.options?.onlyStep !== undefined || e.options?.fromStep !== undefined) return undefined;
  const names = new Map(t.actions.map((a) => [a.id, a.name || describeAction(a)]));
  const finishedAt = e.finishedAt ?? Date.now();
  const failed = e.steps.find((s) => s.status === 'failed' && !s.continued);
  // Whole-test retries: the record covers every attempt, and a pass after a failed attempt is flaky.
  const earlier = opts.earlier ?? [];
  const startedAt = earlier[0]?.startedAt ?? e.startedAt;
  const outcome: RunRecord['outcome'] = e.status === 'passed' && earlier.some((x) => x.status !== 'passed') ? 'flaky' : e.status;
  const triage = outcome === 'flaky' ? triageExecution({ execution: e, outcome, earlier, stepNames: t.actions.map((a) => a.name || describeAction(a)) }) : e.status === 'failed' ? e.triage : undefined;
  return {
    id: e.id,
    workspaceId: t.projectId,
    testId: t.id,
    testName: t.name,
    source: 'studio',
    outcome,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    attempts: 1 + earlier.length,
    actorId: e.startedBy,
    ...(e.environment?.name ? { environment: clip(e.environment.name, 40) } : {}),
    ...(e.browser ? { browser: e.browser } : {}),
    ...(e.channel ? { channel: e.channel } : {}),
    ...(e.browserVersion ? { browserVersion: clip(e.browserVersion, 40) } : {}),
    error: failed ? firstLine(failed.error) ?? 'Step failed' : undefined,
    failedStep: failed?.index,
    ...(triage ? { triage: triageRecord(triage) } : {}),
    steps: e.steps.map((s) => ({
      actionId: s.actionId, index: s.index, name: clip(names.get(s.actionId) ?? `Step ${s.index + 1}`)!, status: s.status,
      durationMs: s.durationMs, healed: s.healed || undefined, error: s.status === 'failed' ? firstLine(s.error) : undefined,
      ...(num(s.api?.status) !== undefined ? { httpStatus: num(s.api!.status) } : {}),
      ...(s.visual ? { visual: visualRecord(s.visual) } : {}),
      ...(s.continued ? { continued: true } : {}),
      ...(s.exceptions?.length ? { exceptions: s.exceptions.length } : {}),
    })),
    heals: (e.healProposals ?? []).map((h) => healRecord(h, names.get(h.actionId) ?? '', opts.autoApplied?.has(h.id) ? { auto: true, decidedAt: finishedAt, decidedBy: e.startedBy } : {})),
    ...(e.accessibility ? { a11y: a11yRecord(e.accessibility) } : {}),
    ...(e.device ? { device: clip(e.device) } : {}),
    ...(e.quarantined ? { quarantined: true } : {}),
    ...(() => { const l = logsRecord(e.serverLogs, failed?.index); return l ? { logs: l } : {}; })(),
  };
}

const isBrowserName = (v: unknown): v is BrowserName => (BROWSER_NAMES as readonly unknown[]).includes(v);
const isBrowserChannel = (v: unknown): v is BrowserChannel => (BROWSER_CHANNELS as readonly unknown[]).includes(v);

export class UploadError extends Error {}

/** Same report uploaded twice (a re-run job, a retried step) maps to the same batch. */
export function batchIdFor(r: Pick<RunReport, 'tenant' | 'startedAt' | 'finishedAt' | 'ci'>, workspaceId: string): string {
  const key = [r.tenant, workspaceId, r.startedAt, r.finishedAt, r.ci?.provider, r.ci?.runId, r.ci?.commit].join('|');
  return 'ci-' + createHash('sha256').update(key).digest('hex').slice(0, 20);
}

/**
 * Turns an uploaded results.json (RunReport v1) into history records for one
 * workspace. Validates the shape, copies only what the dashboard needs (no
 * logs, screenshots or selectors beyond a label) and bounds every list.
 */
export function runsFromReport(raw: unknown, workspaceId: string, uploadedBy: string, tenant: string): { batch: RunBatch; runs: RunRecord[] } {
  const r = raw as Partial<RunReport> | null;
  if (!r || typeof r !== 'object' || r.tool !== 'healwright') throw new UploadError('Not a healwright results.json (expected "tool": "healwright")');
  if (r.version !== 1) throw new UploadError(`Unsupported results.json version ${String(r.version)}; this studio reads version 1`);
  if ((r.tenant ?? 'default') !== tenant) throw new UploadError(`This report is for tenant "${r.tenant}", but this studio holds tenant "${tenant}"`);
  if (!Array.isArray(r.tests)) throw new UploadError('results.json has no "tests" list');
  if (r.tests.length > UPLOAD_LIMITS.tests) throw new UploadError(`Too many tests in one report (max ${UPLOAD_LIMITS.tests})`);
  const startedAt = num(r.startedAt);
  const finishedAt = num(r.finishedAt);
  if (startedAt === undefined || finishedAt === undefined) throw new UploadError('results.json needs startedAt and finishedAt');
  const ci = {
    provider: clip(r.ci?.provider, 40) ?? 'ci',
    commit: clip(r.ci?.commit, 80), branch: clip(r.ci?.branch, 200), pullRequest: clip(r.ci?.pullRequest, 40),
    runId: clip(r.ci?.runId, 80), runUrl: safeUrl(r.ci?.runUrl), repository: clip(r.ci?.repository, 200),
  };
  const batchId = batchIdFor({ tenant, startedAt, finishedAt, ci }, workspaceId);
  const environment = clip(r.options?.environment, 40);
  const runs: RunRecord[] = [];
  for (const t of r.tests as Partial<TestRunResult>[]) {
    if (!t || typeof t !== 'object' || typeof t.testId !== 'string' || !t.testId) throw new UploadError('Every test in results.json needs a testId');
    if (t.outcome === 'skipped') continue;
    if (t.outcome !== 'passed' && t.outcome !== 'failed' && t.outcome !== 'flaky') throw new UploadError(`Unknown outcome "${String(t.outcome)}" for test ${t.testId}`);
    const attempts = Array.isArray(t.attempts) ? t.attempts : [];
    const last = attempts[attempts.length - 1] as Partial<Execution> | undefined;
    const stepNames = Array.isArray(t.stepNames) ? t.stepNames : [];
    const steps: RunStepRecord[] = (Array.isArray(last?.steps) ? last!.steps : []).slice(0, UPLOAD_LIMITS.stepsPerTest).map((s, i) => ({
      actionId: clip(String(s.actionId ?? i), 80)!,
      index: num(s.index) ?? i,
      name: clip(stepNames[num(s.index) ?? i]) ?? `Step ${(num(s.index) ?? i) + 1}`,
      status: (['passed', 'failed', 'skipped', 'pending', 'running'] as const).includes(s.status as never) ? s.status! : 'pending',
      durationMs: num(s.durationMs),
      healed: s.healed ? true : undefined,
      error: s.status === 'failed' ? firstLine(typeof s.error === 'string' ? s.error : undefined) : undefined,
      ...(num(s.api?.status) !== undefined ? { httpStatus: num(s.api!.status) } : {}),
      ...(s.visual ? { visual: visualRecord(s.visual) } : {}),
      ...(s.continued === true ? { continued: true } : {}),
      ...(Array.isArray(s.exceptions) && s.exceptions.length ? { exceptions: Math.min(s.exceptions.length, 100) } : {}),
    }));
    const seen = new Set<string>();
    const heals = (Array.isArray(t.healProposals) ? t.healProposals : []).filter((h) => h && !seen.has(h.id) && seen.add(h.id)).slice(0, UPLOAD_LIMITS.healsPerTest)
      .map((h) => healRecord(h, stepNames[h.stepIndex] ?? '', h.status === 'accepted' ? { auto: true, decidedAt: finishedAt, decidedBy: uploadedBy } : {}));
    const firstStart = num((attempts[0] as Partial<Execution> | undefined)?.startedAt) ?? startedAt;
    const browser = t.browser === undefined ? undefined : isBrowserName(t.browser) ? t.browser : (() => { throw new UploadError(`Unknown browser "${String(t.browser)}" for test ${t.testId}`); })();
    const duration = num(t.durationMs) ?? 0;
    runs.push({
      // One record per test and browser; Chromium keeps the original id so older uploads still dedupe.
      id: `${batchId}:${t.testId}${browser && browser !== 'chromium' ? `@${browser}` : ''}`.slice(0, 220),
      workspaceId,
      testId: clip(t.testId, 120)!,
      testName: clip(t.name) ?? t.testId,
      source: 'ci',
      outcome: t.outcome,
      ...(browser ? { browser } : {}),
      ...(isBrowserChannel(t.channel) && (browser ?? 'chromium') === 'chromium' ? { channel: t.channel } : {}),
      ...(typeof (attempts[attempts.length - 1] as Partial<Execution> | undefined)?.browserVersion === 'string' ? { browserVersion: clip((attempts[attempts.length - 1] as Partial<Execution>).browserVersion, 40) } : {}),
      startedAt: firstStart,
      finishedAt: firstStart + duration,
      durationMs: duration,
      attempts: Math.max(1, attempts.length),
      actorId: uploadedBy,
      batchId,
      ci,
      ...(environment ? { environment } : {}),
      error: t.outcome === 'failed' ? firstLine(t.error) : undefined,
      failedStep: num(t.failedStep),
      ...(t.outcome !== 'passed' && t.triage ? { triage: triageRecord(t.triage) } : {}),
      steps,
      heals,
      ...(t.accessibility ? (() => { const a = a11yRecord(t.accessibility); return a ? { a11y: a } : {}; })() : {}),
      ...(typeof t.device === 'string' && t.device ? { device: clip(t.device, 80) } : {}),
      ...(t.quarantined ? { quarantined: true } : {}),
      ...(() => { const l = logsRecord(cleanRunLogs(last?.serverLogs), num(t.failedStep)); return l ? { logs: l } : {}; })(),
    });
  }
  const count = (k: RunRecord['outcome']) => runs.filter((x) => x.outcome === k).length;
  const batch: RunBatch = {
    id: batchId, workspaceId, uploadedAt: Date.now(), uploadedBy, startedAt, finishedAt, ci,
    ...(environment ? { environment } : {}),
    ...(() => { const bs = [...new Set(runs.map((x) => x.browser ?? 'chromium'))]; return bs.length > 1 || bs[0] !== 'chromium' && bs.length ? { browsers: bs } : {}; })(),
    totals: { total: runs.length, passed: count('passed'), failed: count('failed'), flaky: count('flaky'), healedSteps: runs.reduce((n, x) => n + x.steps.filter((s) => s.healed).length, 0) },
  };
  return { batch, runs };
}

/** Copies only a known category and bounded text from an (untrusted) triage verdict. */
function triageRecord(t: unknown): RunRecord['triage'] {
  const x = t as Partial<Triage> | null;
  if (!x || typeof x !== 'object' || !TRIAGE_CATEGORIES.includes(x.category as TriageCategory)) return undefined;
  return { category: x.category as TriageCategory, headline: clip(typeof x.headline === 'string' ? x.headline : '', 200) ?? '', signature: clip(typeof x.signature === 'string' ? x.signature : x.category!, 160)! };
}

function safeUrl(u: unknown): string | undefined {
  if (typeof u !== 'string') return undefined;
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? clip(x.toString(), 500) : undefined; } catch { return undefined; }
}
