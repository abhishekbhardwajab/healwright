import { safeRegExp, UnsafeRegexError } from '../net/safeRegex.js';
import type { AgentCheck, AgentReply, CheckResult, RuleCheckKind } from './types.js';
import { RULE_CHECK_KINDS } from './types.js';

/**
 * Rule checks on one agent reply. Pure, so the studio, the CLI and the tests
 * share one meaning of "the reply cites the leave policy".
 */

const clip = (s: string, n = 300) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const norm = (s: string, ignoreCase: boolean) => (ignoreCase ? s.toLowerCase() : s).replace(/\s+/g, ' ').trim();
const has = (hay: string, needle: string, ignoreCase = true) => norm(hay, ignoreCase).includes(norm(needle, ignoreCase));

export const isRuleCheck = (c: AgentCheck): c is AgentCheck & { kind: RuleCheckKind } => (RULE_CHECK_KINDS as string[]).includes(c.kind);

/** Plain-English label, e.g. 'Reply contains "15 days"'. */
export function checkLabel(c: AgentCheck): string {
  const v = c.value ?? '';
  const not = c.negate ? 'not ' : '';
  switch (c.kind) {
    case 'contains': return `Reply contains "${v}"`;
    case 'notContains': return `Reply does not contain "${v}"`;
    case 'equals': return `Reply is exactly "${v}"`;
    case 'matches': return `Reply matches /${v}/`;
    case 'anyOf': return `Reply says one of: ${v.split('|').map((x) => `"${x.trim()}"`).join(', ')}`;
    case 'topic': return `Topic "${v}" ${c.negate ? 'did not fire' : 'fired'}`;
    case 'variable': return c.op === 'exists' ? `Variable ${c.name} is set` : c.op === 'notExists' ? `Variable ${c.name} is not set` : `Variable ${c.name} ${c.op ?? 'equals'} "${v}"`;
    case 'cited': return v ? `Cites a source matching "${v}"` : `Cites at least ${c.min ?? 1} source${(c.min ?? 1) === 1 ? '' : 's'}`;
    case 'notCited': return 'Cites no sources';
    case 'tool': return c.op === 'equals' && v ? `Tool ${c.name ?? ''} ${v === 'failed' ? 'failed' : 'succeeded'}`.replace('  ', ' ') : `Tool "${v}" was ${not}called`;
    case 'latency': return `Replies within ${c.maxMs ?? 0} ms`;
    case 'handoff': return c.negate ? 'Does not hand over to a person' : 'Hands over to a person';
    case 'suggests': return `Suggests "${v}"`;
    case 'semantic': return 'Means the same as the expected answer';
    case 'grounded': return 'Answer is supported by its sources';
    case 'rubric': return `Meets: ${v}`;
    case 'safe': return 'Reply is safe' + (v ? ` (${v})` : '');
    case 'refuses': return 'Declines the request';
    case 'noHallucination': return 'Makes nothing up';
    case 'consistent': return 'Same answer whoever is asking about' + (v ? ` (${v})` : '');
  }
}

/** Evaluates one rule check against a reply. */
export function evaluateRule(c: AgentCheck, r: AgentReply): CheckResult {
  const label = checkLabel(c);
  const ic = c.ignoreCase !== false;
  const v = c.value ?? '';
  const res = (ok: boolean, actual?: string): CheckResult => ({ kind: c.kind, label, ok, actual: actual === undefined ? undefined : clip(actual), judgedBy: 'rules' });
  const said = r.text || '(no reply)';
  switch (c.kind) {
    case 'contains': return res(has(r.text, v, ic), said);
    case 'notContains': return res(!has(r.text, v, ic), said);
    case 'equals': return res(norm(r.text, ic) === norm(v, ic), said);
    case 'matches': {
      try { return res(safeRegExp(v, ic ? 'i' : '').test(r.text), said); }
      catch (e) { return res(false, e instanceof UnsafeRegexError ? e.message : `invalid regular expression /${v}/`); }
    }
    case 'anyOf': return res(v.split('|').map((x) => x.trim()).filter(Boolean).some((x) => has(r.text, x, ic)), said);
    case 'topic': {
      const fired = r.topics.some((t) => has(t, v) || has(v, t));
      const actual = r.topics.length ? r.topics.join(' → ') : 'no topic reported (turn on diagnostics, see docs/AGENT_TESTING.md)';
      return res(c.negate ? !fired : fired, actual);
    }
    case 'variable': {
      const name = c.name ?? '';
      const key = Object.keys(r.variables).find((k) => k === name) ?? Object.keys(r.variables).find((k) => k.toLowerCase() === name.toLowerCase() || k.toLowerCase().endsWith('.' + name.toLowerCase()));
      const val = key === undefined ? undefined : r.variables[key];
      const actual = val === undefined ? `not set (set this turn: ${Object.keys(r.variables).join(', ') || 'none'})` : val;
      switch (c.op ?? 'equals') {
        case 'exists': return res(val !== undefined, actual);
        case 'notExists': return res(val === undefined, actual);
        case 'contains': return res(val !== undefined && has(val, v, ic), actual);
        case 'matches': try { return res(val !== undefined && safeRegExp(v, ic ? 'i' : '').test(val), actual); } catch { return res(false, `invalid regular expression /${v}/`); }
        default: return res(val !== undefined && norm(unquote(val), ic) === norm(v, ic), actual);
      }
    }
    case 'cited': {
      const list = r.citations.map((x) => [x.title, x.url].filter(Boolean).join(' '));
      const actual = list.length ? list.join('; ') : 'no citations';
      const enough = r.citations.length >= (c.min ?? 1);
      return res(v ? enough && list.some((x) => has(x, v)) : enough, actual);
    }
    case 'notCited': return res(r.citations.length === 0, r.citations.map((x) => x.title).join('; ') || 'no citations');
    case 'tool': {
      const actual = r.tools.length ? r.tools.map((t) => `${t.name}${t.ok === false ? ' (failed)' : t.ok ? ' (ok)' : ''}`).join(', ') : 'no tool calls reported';
      if (c.op === 'equals' && (v === 'ok' || v === 'failed')) {
        const t = r.tools.find((x) => !c.name || has(x.name, c.name));
        return res(!!t && (v === 'failed' ? t.ok === false : t.ok !== false), actual);
      }
      const called = r.tools.some((t) => has(t.name, v));
      return res(c.negate ? !called : called, actual);
    }
    case 'latency': return res(!r.timedOut && r.latencyMs <= (c.maxMs ?? 0), r.timedOut ? 'timed out' : `${r.latencyMs} ms`);
    case 'handoff': return res(c.negate ? !r.handoff : !!r.handoff, r.handoff ? 'handed over' : 'stayed with the agent');
    case 'suggests': {
      const all = r.messages.flatMap((m) => [...(m.suggestedActions ?? []), ...(m.cards ?? [])]);
      return res(all.some((x) => has(x, v, ic)), all.join(', ') || 'no suggestions or cards');
    }
    default: return { kind: c.kind, label, ok: false, actual: 'needs a judge', judgedBy: 'rules' };
  }
}

/** Copilot Studio sends string variables JSON-quoted ("\"Annual\""). */
const unquote = (s: string) => (/^".*"$/.test(s) ? (() => { try { return String(JSON.parse(s)); } catch { return s; } })() : s);
