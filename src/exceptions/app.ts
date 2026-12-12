import type { Action, StepResult, UseFlowAction } from '../model/actions.js';
import { classifyError } from './classify.js';
import { describeRecovery, targetText, type Counters, type ExceptionHandler } from './handler.js';
import type { HandledException } from './types.js';

/**
 * The exception chain for app engines (native Android / iOS over Appium,
 * Windows desktop over WinAppDriver). Same levels and rules as web runs; of
 * the recovery steps only "wait" and "pressKey" (desktop) apply to apps, the
 * rest are noted as skipped.
 */
export async function handleAppFailure(o: {
  guard: ExceptionHandler;
  a: Action;
  step: StepResult;
  attempt: number;
  counters: Counters;
  label: string;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  sleep: (ms: number) => Promise<unknown>;
  pressKey?: (key: string) => Promise<unknown>;
  /** Shared-steps groups around the step, innermost first. */
  groups?: UseFlowAction[];
}): Promise<'retry' | 'continue' | 'fail'> {
  const { a, step } = o;
  const message = step.error ?? '';
  const kinds = classifyError(message, a.type);
  const d = o.guard.decide({ message, kinds, stepType: a.type, url: a.metadata.url, targetText: targetText(a.target) }, a, o.groups ?? [], 'step', o.counters);
  if (d.level === 'default' && d.action === 'fail' && !d.passedUp.length) return 'fail';
  const h: HandledException = {
    attempt: o.attempt, kinds, error: message.split('\n')[0].slice(0, 300), level: d.level, source: d.source,
    ruleId: d.rule.id, ruleName: d.rule.name, action: d.rule.action,
    outcome: d.action === 'retry' ? 'retried' : d.action === 'continue' ? 'continued' : 'failed',
  };
  if (d.recovery.length) {
    h.recovery = [];
    for (const { step: r } of d.recovery) {
      try {
        if (r.do === 'wait') { await o.sleep(r.ms); h.recovery.push(`${describeRecovery(r)}: done`); }
        else if (r.do === 'pressKey' && o.pressKey) { await o.pressKey(r.key); h.recovery.push(`${describeRecovery(r)}: done`); }
        else h.recovery.push(`${describeRecovery(r)}: skipped (web pages only)`);
      } catch (e) {
        h.recovery.push(`${describeRecovery(r)}: failed (${String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)})`);
      }
    }
  }
  (step.exceptions ??= []).push(h);
  const why = `${d.source} rule "${d.rule.name}"${d.exhausted ? ' (retries used up)' : ''}`;
  if (d.action === 'retry') {
    if (d.delayMs) await o.sleep(d.delayMs);
    o.log('warn', `Step ${o.label} attempt ${o.attempt} failed (${kinds.join(', ')}); retrying: ${why}`);
  } else if (d.action === 'continue') o.log('warn', `Step ${o.label} failed (${kinds.join(', ')}); continuing: ${why}`);
  else o.log('error', `Step ${o.label} failed (${kinds.join(', ')}); not retried: ${why}`);
  return d.action;
}
