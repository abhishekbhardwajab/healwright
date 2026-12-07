import type { Execution } from '../model/actions.js';
import { triageExecution } from './classify.js';
import type { Triage, TriageCategory } from './types.js';

/**
 * When a failed test is worth running again.
 *
 * A re-run only helps when the failure came from something outside the test
 * and the app's logic: the environment wobbled, something was slow, or an
 * element showed up late. It cannot fix a server error, a wrong value, a
 * visual change or a data clash, so with the default "transient" policy those
 * fail at once instead of costing another full run and hiding as "flaky".
 *
 * Pure and storage-free, so the CLI runner and the studio (and a hosted,
 * multi-tenant service) apply exactly the same rule.
 */

/** any = retry every failure (the old behaviour); transient = only failures a re-run can fix. */
export type RetryOn = 'any' | 'transient';
export const RETRY_ON: readonly RetryOn[] = ['any', 'transient'];
export const DEFAULT_RETRY_ON: RetryOn = 'transient';

/** Categories a re-run can plausibly fix. "Element not found" (test-maintenance) is included: a slow page looks the same as a changed one. */
export const TRANSIENT_CATEGORIES: readonly TriageCategory[] = ['environment', 'performance', 'test-maintenance', 'unknown'];

export interface RetryPolicy {
  /** Whole-test re-runs after a failure (0 = none). */
  retries: number;
  retryOn?: RetryOn;
  /** Wait before each re-run, in ms. Doubles on every further attempt (backoff), capped at 60 s. */
  delayMs?: number;
}

export interface RetryDecision {
  retry: boolean;
  /** Why, in one sentence, for logs and reports. */
  reason: string;
  /** Triage of the failed attempt (computed once, reused by callers). */
  triage?: Triage;
}

export const MAX_RETRIES = 5;
export const MAX_RETRY_DELAY_MS = 60_000;

/** Whether to run a test again after `ex` (attempt number `attempt`, from 1) failed. */
export function decideRetry(ex: Execution, attempt: number, policy: RetryPolicy, stepNames?: string[]): RetryDecision {
  if (ex.status === 'passed') return { retry: false, reason: 'Passed' };
  if (attempt > Math.min(MAX_RETRIES, Math.max(0, policy.retries))) return { retry: false, reason: policy.retries > 0 ? `No retries left (${policy.retries})` : 'Retries are off' };
  // Failed only on the accessibility gate: a re-run finds the same markup.
  if (ex.accessibility?.failed && ex.steps.every((s) => s.status !== 'failed')) return { retry: false, reason: 'Not retried: only the accessibility check failed, and a re-run finds the same markup' };
  const triage = triageExecution({ execution: ex, outcome: 'failed', stepNames });
  if ((policy.retryOn ?? DEFAULT_RETRY_ON) === 'any') return { retry: true, reason: `Retrying (attempt ${attempt + 1})`, triage };
  if (!triage || TRANSIENT_CATEGORIES.includes(triage.category)) return { retry: true, reason: `Retrying (attempt ${attempt + 1}): ${triage ? LABEL[triage.category] : 'unknown failure'} can pass on a re-run`, triage };
  return { retry: false, reason: `Not retried: ${LABEL[triage.category]} (${triage.headline}). A re-run would not change it; use --retry-on any to retry anyway.`, triage };
}

const LABEL: Record<TriageCategory, string> = {
  'product-bug': 'looks like a product bug',
  assertion: 'a check failed',
  'test-maintenance': 'element not found',
  'test-data': 'test data clash',
  environment: 'environment problem',
  performance: 'something was too slow',
  flaky: 'flaky',
  unknown: 'unknown failure',
};

/** Wait before attempt `nextAttempt` (2, 3…): delay, then 2×, 4×… capped. */
export function retryDelayFor(policy: Pick<RetryPolicy, 'delayMs'>, nextAttempt: number): number {
  const base = Math.max(0, policy.delayMs ?? 0);
  if (!base || nextAttempt < 2) return 0;
  return Math.min(MAX_RETRY_DELAY_MS, base * 2 ** (nextAttempt - 2));
}

export function isRetryOn(v: unknown): v is RetryOn {
  return (RETRY_ON as readonly unknown[]).includes(v);
}
