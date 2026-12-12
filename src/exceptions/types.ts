import type { ActionType } from '../model/actions.js';

/**
 * Exception handling for test steps.
 *
 * When a step fails, the error is classified into kinds (element not found,
 * blocked by an overlay, network error…) and handed to a chain of handler
 * levels, most specific first:
 *
 *   step       rules on the step itself (Action.onError)
 *   group      rules on a shared-steps step and on the flow it runs, for every step inside
 *   test       rules on the test (TestCase.exceptions)
 *   run        rules given for this run only (CLI --exceptions file, run options)
 *   workspace  the workspace's rules (studio Exceptions page)
 *   built-in   healwright's own handlers (overlays, stale elements, network blips…)
 *   default    retry the step `stepRetries` times, as before
 *
 * The first rule that matches decides. A rule with action "pass-up" only adds
 * its recovery and screenshot and lets the next level decide; a retry rule
 * that runs out of retries can pass up too (whenExhausted "pass-up").
 */

/** What went wrong, derived from the error text, the step and what the page did. */
export type ErrorKind =
  | 'element-not-found'
  | 'element-blocked'
  | 'element-detached'
  | 'element-not-ready'
  | 'timeout'
  | 'navigation'
  | 'network'
  | 'server-error'
  | 'assertion'
  | 'api-check'
  | 'visual'
  | 'dialog'
  | 'tab-closed'
  | 'crash'
  | 'config'
  | 'unknown';

export const ERROR_KINDS: Array<{ kind: ErrorKind; label: string; hint: string }> = [
  { kind: 'element-not-found', label: 'Element not found', hint: 'No recorded locator matched (also after fallbacks and AI healing).' },
  { kind: 'element-blocked', label: 'Blocked by another element', hint: 'A popup, cookie banner or overlay covered the element.' },
  { kind: 'element-detached', label: 'Stale element', hint: 'The element was replaced while the step used it (re-render).' },
  { kind: 'element-not-ready', label: 'Element not ready', hint: 'Found, but hidden, disabled, read-only or still moving.' },
  { kind: 'timeout', label: 'Timeout', hint: 'The step ran out of time.' },
  { kind: 'navigation', label: 'Navigation failed', hint: 'Opening, reloading or leaving a page failed.' },
  { kind: 'network', label: 'Network error', hint: 'Connection refused, reset, DNS or TLS problem.' },
  { kind: 'server-error', label: 'Server error (5xx)', hint: 'The app answered 500-599 while the step ran.' },
  { kind: 'assertion', label: 'Check failed', hint: 'An assert step did not hold.' },
  { kind: 'api-check', label: 'API check failed', hint: 'An API step got an unexpected answer.' },
  { kind: 'visual', label: 'Visual change', hint: 'A snapshot differs from its baseline.' },
  { kind: 'dialog', label: 'Unexpected dialog', hint: 'An alert, confirm or prompt nobody expected opened during the step.' },
  { kind: 'tab-closed', label: 'Tab closed', hint: 'The tab the step needs is not open.' },
  { kind: 'crash', label: 'Browser or app crashed', hint: 'The page, browser or app session went away.' },
  { kind: 'config', label: 'Setup problem', hint: 'Missing secret, file or setting: a retry cannot fix it.' },
  { kind: 'unknown', label: 'Other', hint: 'Anything else.' },
];

export const EXCEPTION_LEVELS = ['step', 'group', 'test', 'run', 'workspace', 'builtin', 'default'] as const;
export type ExceptionLevel = typeof EXCEPTION_LEVELS[number];

/** When a rule applies. Every condition given must hold; an empty match catches everything. */
export interface ExceptionMatch {
  /** Any of these kinds. */
  kinds?: ErrorKind[];
  /** Error text: case-insensitive substring, or /regex/flags. */
  message?: string;
  /** Only steps of these types. */
  stepTypes?: ActionType[];
  /** Element: case-insensitive substring of its name, role, text or any recorded selector. */
  target?: string;
  /** Page URL at the time of the error: substring, or /regex/flags. */
  url?: string;
}

/** Something to do before the step is retried (or before the run continues). */
export type RecoveryStep =
  /** Press Escape and click the close / accept / "no thanks" button of popups, modals and cookie banners. */
  | { do: 'dismissOverlays' }
  /** Click this element when it is there (Playwright selector: css, text=…, role=button[name="Close"]). Absent = nothing happens. */
  | { do: 'click'; selector: string }
  | { do: 'pressKey'; key: string }
  | { do: 'reload' }
  | { do: 'goBack' }
  | { do: 'navigate'; url: string }
  | { do: 'waitForLoad'; state?: 'load' | 'domcontentloaded' | 'networkidle' }
  | { do: 'wait'; ms: number }
  /**
   * Run shared steps (e.g. "Log in" when the session expired). `steps` is
   * filled in for the run, like a useFlow step; saved rules leave it out.
   */
  | { do: 'runFlow'; flowId: string; flowName?: string; params?: Record<string, string>; steps?: import('../model/actions.js').Action[] };

export type RecoveryKind = RecoveryStep['do'];
export const RECOVERY_KINDS: RecoveryKind[] = ['dismissOverlays', 'click', 'pressKey', 'reload', 'goBack', 'navigate', 'waitForLoad', 'wait', 'runFlow'];

/**
 * retry      run the recovery, wait delayMs, try the step again (up to `retries` times)
 * continue   run the recovery, record the failure as a warning and go on (the test does not fail on it)
 * fail       fail the step now, without retries (the default retry is skipped too)
 * pass-up    run the recovery / screenshot, then let the next level decide
 */
export type ExceptionAction = 'retry' | 'continue' | 'fail' | 'pass-up';

export interface ExceptionRule {
  id: string;
  name: string;
  disabled?: boolean;
  /** 'step' (default): a failing step. 'flow': a whole shared-steps group that failed (retry the group). */
  appliesTo?: 'step' | 'flow';
  match: ExceptionMatch;
  action: ExceptionAction;
  /** retry: how many more attempts (default 1, at most 5). */
  retries?: number;
  /** retry: pause before each retry, in ms (at most 60 s). */
  delayMs?: number;
  /** retry: what happens when the retries run out. Default 'fail'. */
  whenExhausted?: 'fail' | 'continue' | 'pass-up';
  recovery?: RecoveryStep[];
  /** Save an extra screenshot when this rule handles an error. */
  screenshot?: boolean;
  /** Why the rule exists. */
  note?: string;
}

/** A workspace's exception settings (studio Exceptions page, or a JSON file for the CLI). */
export interface ExceptionPolicy {
  rules: ExceptionRule[];
  /** Built-in handlers switched on or off by id; absent = the built-in's own default. */
  builtins?: Record<string, boolean>;
  /** Unexpected alert / confirm / prompt dialogs: dismiss (default) or accept. */
  unexpectedDialogs?: 'dismiss' | 'accept';
  /** Most errors handled (retried or continued) in one run; after that every error fails. Default 25. */
  maxHandledPerRun?: number;
  updatedAt?: number;
  updatedBy?: string;
}

/** One error and what the exception chain did with it (StepResult.exceptions). */
export interface HandledException {
  attempt: number;
  kinds: ErrorKind[];
  /** First line of the error (masked). */
  error: string;
  level: ExceptionLevel;
  /** Where the rule came from: step, "group: Log in", test, workspace, built-in id… */
  source: string;
  ruleId: string;
  ruleName: string;
  action: ExceptionAction;
  /** What the step did next: retried, continued (failure ignored), failed, or passed up. */
  outcome: 'retried' | 'continued' | 'failed' | 'passed-up';
  /** Recovery steps that ran, with their result ("dismissOverlays: clicked Close"). */
  recovery?: string[];
  screenshot?: string;
}

export const EXCEPTION_LIMITS = {
  rulesPerLevel: 50,
  recoveryPerRule: 10,
  maxRetries: 5,
  maxDelayMs: 60_000,
  maxWaitMs: 60_000,
  text: 500,
  name: 80,
  maxHandledPerRun: 200,
  defaultHandledPerRun: 25,
};

export class ExceptionRuleError extends Error {
  readonly status = 400;
}
