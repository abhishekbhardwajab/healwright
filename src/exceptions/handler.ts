import type { Action, ElementTarget, TestCase, UseFlowAction } from '../model/actions.js';
import { activeBuiltins } from './builtins.js';
import type { StepFailure } from './classify.js';
import { EXCEPTION_LIMITS, type ExceptionLevel, type ExceptionPolicy, type ExceptionRule, type RecoveryStep } from './types.js';

/** Rules of one level, as tried for a failure. */
export interface Level {
  level: ExceptionLevel;
  /** "step", "group: Log in", "test", "workspace", "built-in"… */
  source: string;
  rules: ExceptionRule[];
}

/** What to do about one failed attempt. */
export interface Decision {
  /** The rule that decided (a synthetic one for the default level). */
  rule: ExceptionRule;
  level: ExceptionLevel;
  source: string;
  action: 'retry' | 'continue' | 'fail';
  delayMs: number;
  /** Recovery to run first: from pass-up rules on the way, then the deciding rule's own. */
  recovery: Array<{ step: RecoveryStep; from: string }>;
  screenshot: boolean;
  /** Pass-up rules that matched before the deciding rule. */
  passedUp: Array<{ rule: ExceptionRule; level: ExceptionLevel; source: string }>;
  /** Why a retry rule became fail/continue/pass-up (its retries ran out). */
  exhausted?: boolean;
}

export interface HandlerOptions {
  test: TestCase;
  /** Rules for this run only (CLI --exceptions file). */
  run?: ExceptionRule[];
  /** The workspace policy (rules, built-in choices, dialog setting, limit). */
  workspace?: ExceptionPolicy;
  /** Turn every built-in handler off (CLI --no-builtin-handlers). */
  builtinsOff?: boolean;
  platform: 'web' | 'native' | 'desktop';
  /** The default level: retries for a failure no rule handled (ExecutionOptions.stepRetries). */
  defaultRetries: number;
}

/** Per-step retry counters (one per rule), so each rule's `retries` is counted for that step only. */
export type Counters = Map<string, number>;

/**
 * The exception chain of one run. Engines call decide() for every failed
 * attempt and do what it says; the chain itself has no side effects except
 * counting how many errors it handled (the per-run budget).
 */
export class ExceptionHandler {
  private handled = 0;
  readonly maxHandled: number;
  private readonly builtins: ExceptionRule[];

  constructor(private o: HandlerOptions) {
    this.maxHandled = Math.min(o.workspace?.maxHandledPerRun ?? EXCEPTION_LIMITS.defaultHandledPerRun, EXCEPTION_LIMITS.maxHandledPerRun);
    this.builtins = activeBuiltins(o.platform, o.workspace?.builtins, o.builtinsOff, o.defaultRetries);
  }

  get unexpectedDialogs(): 'dismiss' | 'accept' { return this.o.workspace?.unexpectedDialogs ?? 'dismiss'; }
  get handledCount() { return this.handled; }

  /**
   * Levels for a failing step (scope 'step') or a failing shared-steps group
   * (scope 'flow': the useFlow step itself, after its steps ran). `groups`
   * are the useFlow steps around the step, innermost first.
   */
  levels(a: Action, groups: UseFlowAction[], scope: 'step' | 'flow'): Level[] {
    const want = (r: ExceptionRule) => !r.disabled && (r.appliesTo ?? 'step') === scope;
    const out: Level[] = [];
    const push = (level: ExceptionLevel, source: string, rules: ExceptionRule[] | undefined) => {
      const list = (rules ?? []).filter(want);
      if (list.length) out.push({ level, source, rules: list });
    };
    push('step', 'step', a.onError);
    // A failed group is also handled by its flow's own "whole flow" rules.
    if (scope === 'flow' && a.type === 'useFlow') push('group', `shared steps "${a.flowName}"`, a.flowExceptions);
    for (const g of groups) {
      push('group', `group "${g.flowName}"`, g.onError);
      push('group', `shared steps "${g.flowName}"`, g.flowExceptions);
    }
    push('test', 'test', this.o.test.exceptions);
    push('run', 'run', this.o.run);
    push('workspace', 'workspace', this.o.workspace?.rules);
    if (scope === 'step') {
      push('builtin', 'built-in', this.builtins);
      out.push({ level: 'default', source: 'default', rules: [defaultRule(this.o.defaultRetries)] });
    }
    return out;
  }

  /** The decision for one failed attempt. `counters` belongs to the step (or group) and is updated. */
  decide(f: StepFailure, a: Action, groups: UseFlowAction[], scope: 'step' | 'flow', counters: Counters): Decision {
    const recovery: Decision['recovery'] = [];
    const passedUp: Decision['passedUp'] = [];
    let screenshot = false;
    const budgetLeft = this.handled < this.maxHandled;
    for (const lv of this.levels(a, groups, scope)) {
      for (const rule of lv.rules) {
        if (!matches(rule, f)) continue;
        if (rule.action === 'pass-up') {
          passedUp.push({ rule, level: lv.level, source: lv.source });
          for (const s of rule.recovery ?? []) recovery.push({ step: s, from: rule.name });
          screenshot ||= !!rule.screenshot;
          continue;
        }
        const base = { rule, level: lv.level, source: lv.source, passedUp, delayMs: 0 };
        if (rule.action === 'fail') return { ...base, action: 'fail', recovery, screenshot: screenshot || !!rule.screenshot };
        if (!budgetLeft) {
          return { ...base, action: 'fail', recovery: [], screenshot, exhausted: true };
        }
        if (rule.action === 'continue') {
          this.handled++;
          return { ...base, action: 'continue', recovery: [...recovery, ...own(rule)], screenshot: screenshot || !!rule.screenshot };
        }
        // retry
        const key = `${lv.level}:${lv.source}:${rule.id}`;
        const used = counters.get(key) ?? 0;
        const max = rule.retries ?? 1;
        if (used < max) {
          counters.set(key, used + 1);
          this.handled++;
          // Delays double on each retry of the same rule (1 s, 2 s, 4 s…), capped.
          const delayMs = rule.delayMs ? Math.min(rule.delayMs * 2 ** used, EXCEPTION_LIMITS.maxDelayMs) : 0;
          return { ...base, action: 'retry', delayMs, recovery: [...recovery, ...own(rule)], screenshot: screenshot || !!rule.screenshot };
        }
        const then = rule.whenExhausted ?? 'fail';
        if (then === 'pass-up') { passedUp.push({ rule, level: lv.level, source: lv.source }); continue; }
        if (then === 'continue') { this.handled++; return { ...base, action: 'continue', recovery, screenshot, exhausted: true }; }
        return { ...base, action: 'fail', recovery, screenshot, exhausted: true };
      }
    }
    // Nothing decided (only possible for a group: no default level there).
    return { rule: defaultRule(0), level: 'default', source: 'default', action: 'fail', delayMs: 0, recovery, screenshot, passedUp };
  }

  /** True when some level might retry a failure of these kinds (used to hold expensive AI reviews for the last attempt). */
  mayRetry(f: StepFailure, a: Action, groups: UseFlowAction[], counters: Counters): boolean {
    const save = this.handled;
    const d = this.decide(f, a, groups, 'step', new Map(counters));
    this.handled = save;
    return d.action === 'retry';
  }
}

function own(rule: ExceptionRule) {
  return (rule.recovery ?? []).map((step) => ({ step, from: rule.name }));
}

export function defaultRule(retries: number): ExceptionRule {
  return { id: 'default', name: retries > 0 ? `Default: retry ${retries} time${retries === 1 ? '' : 's'}` : 'Default: fail', match: {}, action: retries > 0 ? 'retry' : 'fail', retries: Math.max(1, retries) };
}

/** Does this rule apply to this failure? */
export function matches(rule: ExceptionRule, f: StepFailure): boolean {
  const m = rule.match;
  if (m.kinds?.length && !m.kinds.some((k) => f.kinds.includes(k))) return false;
  if (m.stepTypes?.length && !m.stepTypes.includes(f.stepType)) return false;
  if (m.message && !textMatches(m.message, f.message)) return false;
  if (m.url && !textMatches(m.url, f.url ?? '')) return false;
  if (m.target && !(f.targetText ?? '').toLowerCase().includes(m.target.toLowerCase())) return false;
  return true;
}

/** Substring (case-insensitive), or /regex/flags (checked for safety when the rule was saved). */
export function textMatches(pattern: string, value: string): boolean {
  const v = value.slice(0, 2000);
  const re = /^\/(.*)\/([imsu]*)$/s.exec(pattern);
  if (re) { try { return new RegExp(re[1], re[2]).test(v); } catch { return false; } }
  return v.toLowerCase().includes(pattern.toLowerCase());
}

/** Words of an element that `match.target` is compared with. */
export function targetText(t: ElementTarget | undefined): string {
  if (!t) return '';
  return [t.accessibleName, t.role, t.tagName, t.text, t.attributes?.id, t.attributes?.name, t.attributes?.placeholder, ...t.selectors.map((s) => `${s.strategy}=${s.value}${s.options?.name ? ` ${s.options.name}` : ''}`)]
    .filter(Boolean).join(' | ').slice(0, 2000);
}

/** Human summary of a recovery step for logs. */
export function describeRecovery(s: RecoveryStep): string {
  switch (s.do) {
    case 'dismissOverlays': return 'close popups and banners';
    case 'click': return `click ${s.selector} if present`;
    case 'pressKey': return `press ${s.key}`;
    case 'reload': return 'reload the page';
    case 'goBack': return 'go back';
    case 'navigate': return `open ${s.url}`;
    case 'waitForLoad': return `wait for ${s.state ?? 'load'}`;
    case 'wait': return `wait ${s.ms} ms`;
    case 'runFlow': return `run shared steps "${s.flowName ?? s.flowId}"`;
  }
}
