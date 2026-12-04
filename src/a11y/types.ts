import type { A11yStandard } from './standards.js';

/**
 * Accessibility results of a replay.
 *
 * A replay scans each distinct page state it reaches with axe-core, plus
 * healwright's own interaction checks on the elements the test actually
 * clicks and types into. Findings are grouped by rule, so the same broken
 * button on ten pages is one violation with ten nodes, not ten problems.
 */

export type A11yImpact = 'minor' | 'moderate' | 'serious' | 'critical';
export const IMPACT_ORDER: A11yImpact[] = ['minor', 'moderate', 'serious', 'critical'];
export const impactRank = (i?: string) => Math.max(0, IMPACT_ORDER.indexOf((i ?? 'minor') as A11yImpact));

export type A11yMode = 'off' | 'pages' | 'every-step';

export interface A11yOptions {
  /** off | pages (each distinct URL once, default when on) | every-step (also dialogs and other in-page states). */
  mode?: A11yMode;
  /** Conformance target. Default wcag22aa. */
  standard?: A11yStandard;
  /** Fail the run when a violation at or above this impact is found. Unset = report only. */
  failOn?: A11yImpact;
  /** Rule ids to skip (e.g. a known contrast issue the team has accepted). */
  ignoreRules?: string[];
  /** Also run axe "best-practice" rules (not WCAG requirements). */
  bestPractices?: boolean;
}

export interface A11yNode {
  /** CSS path axe used, joined across frames with " >>> ". */
  target: string;
  /** Outer HTML, clipped and secret-masked. */
  html: string;
  /** What is wrong with this element, from axe. */
  failureSummary?: string;
  /** Page it was seen on. */
  url: string;
  /** Step after which it was first seen (0-based); -1 = before the first step. */
  stepIndex: number;
}

export interface A11yViolation {
  /** axe rule id, or hw-* for healwright interaction checks. */
  id: string;
  impact: A11yImpact;
  /** One-line rule help, e.g. "Buttons must have discernible text". */
  help: string;
  description: string;
  helpUrl?: string;
  /** WCAG success criteria ("1.4.3"). Empty for best-practice rules. */
  wcag: string[];
  /** axe-core | healwright */
  engine: 'axe-core' | 'healwright';
  /** Elements that fail, at most A11Y_LIMITS.nodesPerRule. */
  nodes: A11yNode[];
  /** Total failing elements, including ones not kept in nodes. */
  nodeCount: number;
  /** Optional AI explanation, filled on request. */
  ai?: A11yAdvice;
}

export interface A11yScan {
  url: string;
  title: string;
  stepIndex: number;
  at: number;
  durationMs: number;
  violations: number;
  /** Rules axe could not decide (needs a person). */
  incomplete: number;
  passes: number;
  error?: string;
}

export interface A11yTotals {
  rules: number;
  nodes: number;
  critical: number;
  serious: number;
  moderate: number;
  minor: number;
}

export interface A11yReport {
  standard: A11yStandard;
  /** "WCAG 2.2 AA" */
  standardLabel: string;
  engine: string;
  mode: A11yMode;
  failOn?: A11yImpact;
  /** true when failOn is set and a violation at or above it was found. */
  failed: boolean;
  scans: A11yScan[];
  violations: A11yViolation[];
  /** axe rule ids that need manual review on these pages (incomplete results). */
  needsReview: Array<{ id: string; help: string; wcag: string[]; nodeCount: number }>;
  totals: A11yTotals;
}

/** AI help for one violation: what it means and how to fix it in this code. */
export interface A11yAdvice {
  model: string;
  explanation: string;
  whoIsAffected: string;
  fixSteps: string[];
  /** Corrected HTML for the first failing element. */
  codeExample?: string;
  /** Possible false positive, with the reason. */
  falsePositive?: string;
  at: number;
}

export const A11Y_LIMITS = { nodesPerRule: 15, html: 400, rules: 100, scansPerRun: 60 } as const;
