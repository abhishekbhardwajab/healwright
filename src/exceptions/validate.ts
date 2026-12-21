import { newId, type ActionType } from '../model/actions.js';
import { unsafeRegexReason } from '../net/safeRegex.js';
import {
  ERROR_KINDS, EXCEPTION_LIMITS as L, ExceptionRuleError, RECOVERY_KINDS,
  type ErrorKind, type ExceptionAction, type ExceptionPolicy, type ExceptionRule, type RecoveryStep,
} from './types.js';
import { BUILTIN_HANDLERS } from './builtins.js';

const ACTIONS: ExceptionAction[] = ['retry', 'continue', 'fail', 'pass-up'];
const KINDS = new Set<string>(ERROR_KINDS.map((k) => k.kind));
// Kept in sync with src/model/validate.ts ACTION_TYPES (not imported: that module imports this one).
const STEP_TYPES = new Set<string>([
  'navigate', 'goBack', 'goForward', 'reload', 'click', 'dblclick', 'rightClick', 'hover', 'fill', 'clear', 'press',
  'select', 'check', 'uncheck', 'setInputFiles', 'scroll', 'dragTo', 'tap', 'swipe', 'wait', 'assert', 'switchTab',
  'closeTab', 'useFlow', 'api', 'mcp', 'snapshot',
]);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const given = (v: unknown, what: string, max?: number) => (v === undefined || v === null ? '' : text(v, what, max));

function text(v: unknown, what: string, max = L.text): string {
  if (typeof v !== 'string' && typeof v !== 'number') throw new ExceptionRuleError(`${what} must be text`);
  const s = String(v).trim();
  if (s.length > max) throw new ExceptionRuleError(`${what} is longer than ${max} characters`);
  return s;
}

/** "/re/i" -> checked for patterns that could freeze the server; plain text passes. */
function pattern(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = text(v, what);
  const m = /^\/(.*)\/([imsu]*)$/s.exec(s);
  if (m) {
    const why = unsafeRegexReason(m[1]);
    if (why) throw new ExceptionRuleError(`${what}: the pattern is not allowed: ${why}`);
    try { new RegExp(m[1], m[2]); } catch (e) { throw new ExceptionRuleError(`${what}: ${(e as Error).message}`); }
  }
  return s || undefined;
}

function num(v: unknown, what: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ExceptionRuleError(`${what} must be a number`);
  return Math.round(Math.min(max, Math.max(min, n)));
}

function recovery(v: unknown, where: string): RecoveryStep {
  if (!isObj(v) || typeof v.do !== 'string' || !RECOVERY_KINDS.includes(v.do as RecoveryStep['do'])) {
    throw new ExceptionRuleError(`${where}: recovery steps are one of ${RECOVERY_KINDS.join(', ')}`);
  }
  switch (v.do) {
    case 'click': { const selector = given(v.selector, `${where}: click selector`); if (!selector) throw new ExceptionRuleError(`${where}: click needs a selector`); return { do: 'click', selector }; }
    case 'pressKey': { const key = given(v.key, `${where}: key`, 60); if (!key) throw new ExceptionRuleError(`${where}: pressKey needs a key, e.g. Escape`); return { do: 'pressKey', key }; }
    case 'navigate': { const url = given(v.url, `${where}: url`, 2000); if (!url) throw new ExceptionRuleError(`${where}: navigate needs a url`); return { do: 'navigate', url }; }
    case 'waitForLoad': {
      const state = v.state === undefined ? undefined : String(v.state);
      if (state && !['load', 'domcontentloaded', 'networkidle'].includes(state)) throw new ExceptionRuleError(`${where}: waitForLoad state is load, domcontentloaded or networkidle`);
      return state ? { do: 'waitForLoad', state: state as 'load' } : { do: 'waitForLoad' };
    }
    case 'wait': return { do: 'wait', ms: num(v.ms, `${where}: wait ms`, 0, L.maxWaitMs) ?? 1000 };
    case 'runFlow': {
      const flowId = given(v.flowId, `${where}: flowId`, 100);
      if (!flowId) throw new ExceptionRuleError(`${where}: runFlow needs the shared steps to run (flowId)`);
      const out: RecoveryStep = { do: 'runFlow', flowId };
      if (v.flowName !== undefined) out.flowName = text(v.flowName, `${where}: flowName`, 200);
      if (isObj(v.params)) out.params = Object.fromEntries(Object.entries(v.params).filter(([, x]) => typeof x === 'string' || typeof x === 'number').slice(0, 50).map(([k, x]) => [k.slice(0, 64), String(x).slice(0, 2000)]));
      // Resolved steps are never accepted from outside: they are looked up for each run.
      return out;
    }
    default: return { do: v.do } as RecoveryStep;
  }
}

/** Cleans one rule; throws ExceptionRuleError naming what is wrong. */
export function checkRule(raw: unknown, where: string): ExceptionRule {
  if (!isObj(raw)) throw new ExceptionRuleError(`${where} is not a rule object`);
  const action = String(raw.action ?? '');
  if (!ACTIONS.includes(action as ExceptionAction)) throw new ExceptionRuleError(`${where}: action must be one of ${ACTIONS.join(', ')}`);
  const m = raw.match === undefined || raw.match === null ? {} : raw.match;
  if (!isObj(m)) throw new ExceptionRuleError(`${where}: match must be an object`);
  const list = (v: unknown, what: string, ok: Set<string>): string[] | undefined => {
    if (v === undefined || v === null) return undefined;
    const arr = Array.isArray(v) ? v : [v];
    const out = [...new Set(arr.map((x) => String(x)))];
    const bad = out.find((x) => !ok.has(x));
    if (bad) throw new ExceptionRuleError(`${where}: unknown ${what} "${bad.slice(0, 40)}"`);
    return out.length ? out : undefined;
  };
  const match: ExceptionRule['match'] = {};
  const kinds = list(m.kinds, 'error kind', KINDS); if (kinds) match.kinds = kinds as ErrorKind[];
  const stepTypes = list(m.stepTypes, 'step type', STEP_TYPES); if (stepTypes) match.stepTypes = stepTypes as ActionType[];
  const message = pattern(m.message, `${where}: message`); if (message) match.message = message;
  const url = pattern(m.url, `${where}: url`); if (url) match.url = url;
  if (m.target !== undefined && m.target !== null && m.target !== '') match.target = text(m.target, `${where}: target`, 200);
  const rule: ExceptionRule = {
    id: typeof raw.id === 'string' && /^[\w:.-]{1,100}$/.test(raw.id) ? raw.id : newId('exc'),
    name: raw.name === undefined || raw.name === null || raw.name === '' ? defaultName(action as ExceptionAction, match) : text(raw.name, `${where}: name`, L.name),
    match,
    action: action as ExceptionAction,
  };
  if (raw.disabled === true) rule.disabled = true;
  if (raw.appliesTo !== undefined && raw.appliesTo !== null) {
    if (raw.appliesTo !== 'step' && raw.appliesTo !== 'flow') throw new ExceptionRuleError(`${where}: appliesTo is "step" or "flow"`);
    if (raw.appliesTo === 'flow') rule.appliesTo = 'flow';
  }
  if (rule.action === 'retry') {
    rule.retries = num(raw.retries, `${where}: retries`, 1, L.maxRetries) ?? 1;
    const d = num(raw.delayMs, `${where}: delayMs`, 0, L.maxDelayMs); if (d) rule.delayMs = d;
    if (raw.whenExhausted !== undefined && raw.whenExhausted !== null && raw.whenExhausted !== 'fail') {
      if (raw.whenExhausted !== 'continue' && raw.whenExhausted !== 'pass-up') throw new ExceptionRuleError(`${where}: whenExhausted is fail, continue or pass-up`);
      rule.whenExhausted = raw.whenExhausted;
    }
  }
  if (raw.recovery !== undefined && raw.recovery !== null) {
    if (!Array.isArray(raw.recovery)) throw new ExceptionRuleError(`${where}: recovery must be a list`);
    if (raw.recovery.length > L.recoveryPerRule) throw new ExceptionRuleError(`${where}: at most ${L.recoveryPerRule} recovery steps`);
    const r = raw.recovery.map((x, i) => recovery(x, `${where}, recovery ${i + 1}`));
    if (r.length) rule.recovery = r;
  }
  if (raw.screenshot === true) rule.screenshot = true;
  if (raw.note !== undefined && raw.note !== null && raw.note !== '') rule.note = text(raw.note, `${where}: note`);
  return rule;
}

/** A list of rules (one level); ids made unique. */
export function checkRules(input: unknown, label = 'Exception rules'): ExceptionRule[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ExceptionRuleError(`${label} must be a list`);
  if (input.length > L.rulesPerLevel) throw new ExceptionRuleError(`${label}: at most ${L.rulesPerLevel} rules`);
  const seen = new Set<string>();
  return input.map((r, i) => {
    const rule = checkRule(r, `${label}, rule ${i + 1}`);
    if (seen.has(rule.id)) rule.id = newId('exc');
    seen.add(rule.id);
    return rule;
  });
}

/** A workspace policy (or a CLI --exceptions file: a policy, or just a list of rules). */
export function checkPolicy(input: unknown): ExceptionPolicy {
  if (Array.isArray(input)) return { rules: checkRules(input) };
  if (!isObj(input)) throw new ExceptionRuleError('Send the exception settings as an object with "rules"');
  const out: ExceptionPolicy = { rules: checkRules(input.rules) };
  if (input.builtins !== undefined && input.builtins !== null) {
    if (!isObj(input.builtins)) throw new ExceptionRuleError('builtins must be an object of id: true/false');
    const ids = new Set(BUILTIN_HANDLERS.map((b) => b.rule.id));
    out.builtins = {};
    for (const [k, v] of Object.entries(input.builtins)) {
      if (!ids.has(k)) throw new ExceptionRuleError(`Unknown built-in handler "${k.slice(0, 60)}"`);
      out.builtins[k] = v === true;
    }
  }
  if (input.unexpectedDialogs !== undefined && input.unexpectedDialogs !== null) {
    if (input.unexpectedDialogs !== 'dismiss' && input.unexpectedDialogs !== 'accept') throw new ExceptionRuleError('unexpectedDialogs is dismiss or accept');
    out.unexpectedDialogs = input.unexpectedDialogs;
  }
  const max = num(input.maxHandledPerRun, 'maxHandledPerRun', 0, L.maxHandledPerRun);
  if (max !== undefined) out.maxHandledPerRun = max;
  return out;
}

function defaultName(action: ExceptionAction, m: ExceptionRule['match']): string {
  const what = m.kinds?.length ? m.kinds.join(' / ') : m.message ? `"${m.message.slice(0, 30)}"` : 'any error';
  const verb = { retry: 'Retry on', continue: 'Continue on', fail: 'Fail fast on', 'pass-up': 'Note' }[action];
  return `${verb} ${what}`.slice(0, L.name);
}
