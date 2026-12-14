/**
 * Failure triage: evidence captured while a step runs, and the verdict on why
 * a test failed. Kept free of Playwright and of storage so the same rules run
 * in the studio, the CLI, and a hosted (multi-tenant) service.
 */

/** Something the page or the network did while a step ran. */
export interface StepEvidence {
  kind: 'http' | 'network' | 'console' | 'pageerror';
  /** Short, masked, single-line description. */
  message: string;
  /** http: response status. */
  status?: number;
  method?: string;
  /** Origin + path only: query strings and fragments are dropped (they can hold tokens). */
  url?: string;
  /** Playwright resource type: document, xhr, fetch, script… */
  resourceType?: string;
  /** network: Chromium error text such as net::ERR_CONNECTION_REFUSED. */
  errorText?: string;
}

export type TriageCategory =
  /** The app answered with a server error or threw: most likely a real bug. */
  | 'product-bug'
  /** The app behaved differently from what the test expects (text, URL, state). */
  | 'assertion'
  /** The page changed and no locator (or heal) found the element: the test needs updating. */
  | 'test-maintenance'
  /** The test's data clashed with what is already there (409, "already exists"…). */
  | 'test-data'
  /** The environment was down, unreachable, misconfigured or signed out. */
  | 'environment'
  /** Something was too slow: waits or the whole test timed out. */
  | 'performance'
  /** Failed, then passed on a retry. */
  | 'flaky'
  | 'unknown';

export interface Triage {
  category: TriageCategory;
  confidence: 'high' | 'medium' | 'low';
  /** One line for people: "Server error 500 on POST /api/orders". */
  headline: string;
  /** The evidence behind the verdict, most telling first. */
  reasons: string[];
  /** What to do next, in one sentence. */
  nextStep: string;
  /** Who usually owns this kind of failure. */
  owner: 'developers' | 'qa' | 'devops' | 'unknown';
  /** Stable key used to group failures that share one root cause across tests. */
  signature: string;
  /** 0-based step the verdict is about, when there is one. */
  step?: number;
  /** A server log error at the failing step backs this verdict (src/logs). */
  logs?: { fingerprint: string; status: 'new' | 'linked'; issueKey?: string; issueUrl?: string; service?: string };
}

/** A root cause shared by one or more failing tests in a run. */
export interface TriageCluster {
  signature: string;
  category: TriageCategory;
  headline: string;
  nextStep: string;
  owner: Triage['owner'];
  tests: Array<{ testId: string; name: string; outcome: string }>;
}

export const TRIAGE_CATEGORIES: TriageCategory[] = ['product-bug', 'assertion', 'test-maintenance', 'test-data', 'environment', 'performance', 'flaky', 'unknown'];

export const CATEGORY_LABEL: Record<TriageCategory, string> = {
  'product-bug': 'Product bug',
  assertion: 'Behaviour changed',
  'test-maintenance': 'Test needs updating',
  'test-data': 'Test data clash',
  environment: 'Environment problem',
  performance: 'Too slow',
  flaky: 'Flaky',
  unknown: 'Unclear',
};
