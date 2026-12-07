import { z } from 'zod/v4';
import { criterion } from './standards.js';
import type { A11yAdvice, A11yReport, A11yViolation } from './types.js';
import type { AiModel } from '../ai/types.js';

/**
 * Optional AI help on top of the deterministic scan: explains a violation in
 * plain words for this specific markup and proposes a corrected snippet.
 *
 * The failing HTML comes from the app under test, so it is untrusted: it is
 * escaped into a tagged block, the model is told to ignore instructions in
 * it, and the answer is schema-checked. Advice never changes the verdict:
 * the violation stays whatever axe-core said it was.
 */

export const A11yAdviceResponseSchema = z.object({
  explanation: z.string(),
  whoIsAffected: z.string(),
  fixSteps: z.array(z.string()),
  /** Corrected HTML for the first element, or "" when not applicable. */
  codeExample: z.string(),
  /** Why this may be a false positive, or "" when it looks real. */
  falsePositive: z.string(),
});
export type A11yAdviceResponse = z.infer<typeof A11yAdviceResponseSchema>;

export interface A11yAdviceRequest {
  rule: { id: string; help: string; description: string; impact: string; engine: string };
  wcag: Array<{ id: string; name: string; level: string; summary: string; fix: string }>;
  /** Up to 3 failing elements: html, CSS target, axe's failure summary. */
  elements: Array<{ html: string; target: string; failureSummary?: string; url: string }>;
}

export function adviceRequest(v: A11yViolation): A11yAdviceRequest {
  return {
    rule: { id: v.id, help: v.help, description: v.description, impact: v.impact, engine: v.engine },
    wcag: v.wcag.map((id) => criterion(id)).filter((c) => !!c).map((c) => ({ id: c!.id, name: c!.name, level: c!.level, summary: c!.summary, fix: c!.fix })),
    elements: v.nodes.slice(0, 3).map((n) => ({ html: n.html, target: n.target, failureSummary: n.failureSummary, url: n.url })),
  };
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Ask the model about one violation and attach the advice to it. */
export async function adviseViolation(ai: AiModel, v: A11yViolation): Promise<A11yAdvice> {
  if (!ai.adviseA11y) throw new Error(`${ai.name} does not support accessibility advice`);
  const r = await ai.adviseA11y(adviceRequest(v));
  const advice: A11yAdvice = {
    model: ai.name,
    explanation: clip(r.explanation, 1500),
    whoIsAffected: clip(r.whoIsAffected, 500),
    fixSteps: r.fixSteps.slice(0, 8).map((s) => clip(s, 400)),
    ...(r.codeExample.trim() ? { codeExample: clip(r.codeExample, 2000) } : {}),
    ...(r.falsePositive.trim() ? { falsePositive: clip(r.falsePositive, 500) } : {}),
    at: Date.now(),
  };
  v.ai = advice;
  return advice;
}

/**
 * Advise on the most important violations of a report (highest impact first),
 * at most `max` model calls. Failures are returned, not thrown: advice is extra.
 */
export async function adviseReport(ai: AiModel, report: A11yReport, max = 5): Promise<{ advised: number; errors: string[] }> {
  const errors: string[] = [];
  let advised = 0;
  for (const v of report.violations.slice(0, Math.max(0, max))) {
    if (v.ai) continue;
    try { await adviseViolation(ai, v); advised++; } catch (e) { errors.push(`${v.id}: ${(e as Error).message}`); }
  }
  return { advised, errors };
}
