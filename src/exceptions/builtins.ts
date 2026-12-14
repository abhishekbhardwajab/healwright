import type { ExceptionRule } from './types.js';

export interface BuiltinHandler {
  rule: ExceptionRule;
  /** On unless the workspace (or the run) turns it off. */
  defaultOn: boolean;
  /** Plain description for the Exceptions page and docs. */
  description: string;
  /** Platforms it makes sense on. */
  platforms: Array<'web' | 'native' | 'desktop'>;
}

/**
 * healwright's own handlers, tried after every user level and before the
 * default retry. Each one is a normal rule, so the Exceptions page can show
 * exactly what it does, and a workspace can turn it off or copy and change it.
 */
export const BUILTIN_HANDLERS: BuiltinHandler[] = [
  {
    rule: { id: 'builtin:crash', name: 'Crashed browser or app: fail at once', match: { kinds: ['crash', 'tab-closed'] }, action: 'fail' },
    defaultOn: true,
    description: 'A crashed page, closed browser or lost app session will not come back on a retry, so the step fails at once.',
    platforms: ['web', 'native', 'desktop'],
  },
  {
    rule: { id: 'builtin:config', name: 'Setup problem: fail at once', match: { kinds: ['config'] }, action: 'fail' },
    defaultOn: true,
    description: 'A missing secret, upload file or setting fails the same way every time, so it is not retried.',
    platforms: ['web', 'native', 'desktop'],
  },
  {
    rule: { id: 'builtin:overlay', name: 'Popup or banner in the way: close it and retry', match: { kinds: ['element-blocked'] }, action: 'retry', retries: 2, recovery: [{ do: 'dismissOverlays' }] },
    defaultOn: true,
    description: 'When a modal, cookie banner or newsletter popup covers the element, press Escape and click its close / "no thanks" button (accept only on cookie banners), then try the step again (twice at most).',
    platforms: ['web'],
  },
  {
    rule: { id: 'builtin:dialog', name: 'Unexpected dialog: dismiss it and retry', match: { kinds: ['dialog'] }, action: 'retry', retries: 1 },
    defaultOn: true,
    description: 'An alert, confirm or prompt that was not recorded is dismissed (or accepted, per the workspace setting) and logged, and the step is tried again.',
    platforms: ['web'],
  },
  {
    rule: { id: 'builtin:stale', name: 'Stale element: retry', match: { kinds: ['element-detached'] }, action: 'retry', retries: 2, delayMs: 250 },
    defaultOn: true,
    description: 'The page re-rendered the element while the step used it. Look it up again after a short pause.',
    platforms: ['web', 'native', 'desktop'],
  },
  {
    rule: { id: 'builtin:network', name: 'Network blip on page load: wait and retry', match: { kinds: ['network', 'navigation'], stepTypes: ['navigate', 'reload', 'goBack', 'goForward', 'api'] }, action: 'retry', retries: 2, delayMs: 1000 },
    defaultOn: true,
    description: 'A page load or API call that hit a refused, reset or timed-out connection is tried again after 1 s, then 2 s.',
    platforms: ['web'],
  },
  {
    rule: { id: 'builtin:slow-page', name: 'Slow page: wait for it to settle and retry', match: { kinds: ['element-not-found', 'element-not-ready', 'timeout'] }, action: 'retry', retries: 1, recovery: [{ do: 'waitForLoad', state: 'networkidle' }] },
    defaultOn: true,
    description: 'The element was not there (or not ready) in time: wait until the page stops loading, then try once more. Replaces the plain default retry for these errors.',
    platforms: ['web'],
  },
  {
    rule: { id: 'builtin:checks-fail-fast', name: 'Failed checks: do not retry', match: { kinds: ['assertion', 'api-check', 'visual'] }, action: 'fail' },
    defaultOn: false,
    description: 'Checks already wait for their whole timeout, so a retry rarely changes the answer and doubles the time a failing run takes. Off by default.',
    platforms: ['web', 'native', 'desktop'],
  },
  {
    rule: { id: 'builtin:server-error', name: 'Server error (5xx): fail at once', match: { kinds: ['server-error'] }, action: 'fail' },
    defaultOn: false,
    description: 'When the app answered 500-599 during the step, report it as is instead of retrying (a retry can hide a real bug). Off by default.',
    platforms: ['web'],
  },
];

/**
 * Built-ins switched on for a run: defaults, then the workspace's choices.
 * A built-in retry never retries fewer times than the default level would
 * (stepRetries), and "slow page", which stands in for the default retry, is
 * left out when step retries are 0.
 */
export function activeBuiltins(platform: 'web' | 'native' | 'desktop', choices: Record<string, boolean> | undefined, allOff = false, defaultRetries = 1): ExceptionRule[] {
  if (allOff) return [];
  return BUILTIN_HANDLERS
    .filter((b) => b.platforms.includes(platform) && (choices?.[b.rule.id] ?? b.defaultOn))
    .filter((b) => !(b.rule.id === 'builtin:slow-page' && defaultRetries <= 0))
    .map((b) => (b.rule.action === 'retry' ? { ...b.rule, retries: Math.max(b.rule.retries ?? 1, defaultRetries) } : b.rule));
}
