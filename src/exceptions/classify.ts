import type { ActionType } from '../model/actions.js';
import type { StepEvidence } from '../triage/types.js';
import type { ErrorKind } from './types.js';

/** Facts about one failed attempt, as the handler chain sees them. */
export interface StepFailure {
  message: string;
  kinds: ErrorKind[];
  stepType: ActionType;
  url?: string;
  /** Element words used for `match.target` (name, role, text, selectors). */
  targetText?: string;
}

const NAV_STEPS = new Set<ActionType>(['navigate', 'reload', 'goBack', 'goForward']);

/** Ordered: the first matching pattern is the main kind; later ones are added as extra kinds. */
const PATTERNS: Array<[ErrorKind, RegExp]> = [
  ['crash', /Target crashed|Page crashed|browser has been closed|Target page, context or browser has been closed|Browser closed|invalid session id|session (not created|deleted|is gone)|A session is either terminated/i],
  ['tab-closed', /Tab "[^"]*" is not open|no such window|page has been closed/i],
  ['config', /Secret \S+ is not available|outside the studio's uploads folder|No server-side file stored|not set up for this run|were not loaded for this run|Environment variable \S+ is not set/i],
  ['visual', /^Visual change|baseline for this snapshot/i],
  ['api-check', /^API checks? failed/i],
  ['assertion', /expect\(.*\)\.(not\.)?to[A-Z]\w*|Assertion has no target|toHave\w+|toBe\w+|toContain\w+|^Assert(ion)? failed/i],
  ['element-blocked', /intercepts pointer events|would receive the click|element click intercepted|is outside of the viewport|obscured/i],
  ['element-detached', /not attached to the (DOM|page document)|detached from (the )?DOM|element is detached|stale element|StaleElementReference/i],
  ['element-not-ready', /element is not (visible|enabled|editable|stable|an <input>|a <select>)|waiting for element to be (visible|enabled|editable|stable)|element is disabled|not interactable|ElementNotInteractable|invalid element state/i],
  ['element-not-found', /^Element not found|No recorded locator matches|no such element|NoSuchElement|Unable to locate element|An element could not be located/i],
  ['network', /net::ERR_(?!ABORTED)[A-Z_]+|NS_ERROR_[A-Z_]+|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|getaddrinfo|Could not connect to the server|SSL|certificate/i],
  ['timeout', /Timeout \d+ms exceeded|timed out|TimeoutError|deadline exceeded/i],
];

/**
 * Kinds for a failed attempt: the main kind first, then any extra ones (a
 * navigate step that timed out is both "timeout" and "navigation"; a click
 * while the server answered 500 is also "server-error").
 */
export function classifyError(message: string, stepType: ActionType, ctx: { evidence?: StepEvidence[]; unexpectedDialog?: boolean; apiStatus?: number } = {}): ErrorKind[] {
  const text = message.slice(0, 4000);
  const kinds: ErrorKind[] = [];
  const add = (k: ErrorKind) => { if (!kinds.includes(k)) kinds.push(k); };
  if (ctx.unexpectedDialog) add('dialog');
  for (const [kind, re] of PATTERNS) if (re.test(text)) add(kind);
  if (NAV_STEPS.has(stepType) && (kinds.includes('timeout') || kinds.includes('network') || !kinds.length)) add('navigation');
  if ((ctx.apiStatus ?? 0) >= 500 || ctx.evidence?.some((e) => e.kind === 'http' && (e.status ?? 0) >= 500)) add('server-error');
  if (ctx.evidence?.some((e) => e.kind === 'network' && e.resourceType === 'document')) add('network');
  if (!kinds.length) add('unknown');
  return kinds;
}
