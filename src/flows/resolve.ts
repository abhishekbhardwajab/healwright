import { describeAction, type Action, type TestCase, type UseFlowAction } from '../model/actions.js';
import type { ExceptionRule } from '../exceptions/types.js';

/**
 * Shared steps ("flows"): a test marked kind 'flow' that other tests run in
 * place with a `useFlow` step. Flows are looked up fresh for every run, so a
 * fix to the Log in flow fixes every test that signs in.
 */

export class FlowError extends Error {}

/** Flows inside flows are fine, up to this depth (a loop is an error). */
export const MAX_FLOW_DEPTH = 4;

export type FlowLookup = (id: string) => TestCase | undefined;

const PLACEHOLDER = /\$\{([\w.]+)\}/g;

/** ${name} placeholders used anywhere in these steps (typed values, checks, URLs). */
export function placeholders(actions: Action[]): string[] {
  const out = new Set<string>();
  for (const a of actions) {
    const { steps: _s, ...rest } = a as UseFlowAction;
    for (const m of JSON.stringify(rest).matchAll(PLACEHOLDER)) out.add(m[1]);
  }
  return [...out].sort();
}

/** Fills ${name} with params[name] in every string of the steps; other placeholders stay for run time. */
export function fillParams(actions: Action[], params: Record<string, string> | undefined): Action[] {
  if (!params || !Object.keys(params).length) return structuredClone(actions);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.replace(PLACEHOLDER, (m, n: string) => (Object.prototype.hasOwnProperty.call(params, n) ? params[n] : m));
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(actions) as Action[];
}

/**
 * The test as it will run: every useFlow step gets the flow's current steps
 * (params filled, nested flows resolved), and the flows' default variables are
 * added under the test's own. A flow that cannot be found falls back to the
 * steps embedded by an export, else it is an error.
 */
export function resolveFlows(test: TestCase, lookup: FlowLookup): TestCase {
  return resolveWithChain(test, lookup, [test.id]);
}

function resolveWithChain(test: TestCase, lookup: FlowLookup, root: string[]): TestCase {
  const out = structuredClone(test);
  const vars: Record<string, string> = {};
  const visit = (actions: Action[], chain: string[]): Action[] => actions.map((a) => {
    const withRules = a.onError?.length ? { ...a, onError: resolveRecoveryFlows(a.onError, lookup, chain) } : a;
    if (withRules.type !== 'useFlow') return withRules;
    const u = withRules;
    if (chain.includes(u.flowId)) throw new FlowError(`Shared steps "${u.flowName}" use themselves (${[...chain, u.flowId].join(' → ')})`);
    if (chain.length >= MAX_FLOW_DEPTH) throw new FlowError(`Shared steps are nested more than ${MAX_FLOW_DEPTH} deep at "${u.flowName}"`);
    const flow = lookup(u.flowId);
    if (!flow && !u.steps) throw new FlowError(`Shared steps "${u.flowName}" (${u.flowId}) no longer exist. Remove the step or pick other shared steps.`);
    if (flow && flow.kind !== 'flow') throw new FlowError(`"${flow.name}" is not marked as shared steps`);
    const source = flow ? flow.actions : u.steps!;
    if (flow) for (const [k, v] of Object.entries(flow.variables ?? {})) if (!(k in vars)) vars[k] = v;
    const flowRules = flow ? flow.exceptions : u.flowExceptions;
    const next: UseFlowAction = {
      ...u,
      flowName: flow?.name ?? u.flowName,
      reuseSession: flow ? !!flow.reuseSession : u.reuseSession,
      sessionTtlMinutes: flow ? flow.sessionTtlMinutes : u.sessionTtlMinutes,
      steps: visit(fillParams(source, u.params), [...chain, u.flowId]),
    };
    if (flowRules?.length) next.flowExceptions = resolveRecoveryFlows(fillParams(flowRules as never, u.params) as unknown as ExceptionRule[], lookup, [...chain, u.flowId]);
    else delete next.flowExceptions;
    return next;
  });
  out.actions = visit(out.actions, root);
  if (out.exceptions?.length) out.exceptions = resolveRecoveryFlows(out.exceptions, lookup, root);
  out.variables = { ...vars, ...out.variables };
  return out;
}

/**
 * Exception rules whose recovery runs shared steps ("Log in" when the session
 * expired) get the flow's current steps filled in, like a useFlow step. A flow
 * that is missing, or that is already running further up (a loop), is left
 * without steps: that recovery step then fails with a clear message.
 */
export function resolveRecoveryFlows(rules: ExceptionRule[], lookup: FlowLookup, chain: string[] = []): ExceptionRule[] {
  return rules.map((r) => {
    if (!r.recovery?.some((s) => s.do === 'runFlow')) return r;
    return {
      ...r,
      recovery: r.recovery.map((s) => {
        if (s.do !== 'runFlow') return s;
        const { steps: _old, ...rest } = s;
        const flow = lookup(s.flowId);
        if (!flow || flow.kind !== 'flow' || chain.includes(s.flowId) || chain.length >= MAX_FLOW_DEPTH) return rest;
        try {
          const resolved = resolveWithChain({ ...flow, actions: fillParams(flow.actions, s.params) }, lookup, [...chain, s.flowId]);
          return { ...rest, flowName: flow.name, steps: resolved.actions };
        } catch { return rest; }
      }),
    };
  });
}

/** Tests (and flows) whose steps use this flow directly. */
export function flowUsers(tests: TestCase[], flowId: string): TestCase[] {
  return tests.filter((t) => t.id !== flowId && t.actions.some((a) => a.type === 'useFlow' && a.flowId === flowId));
}

/**
 * For code export: useFlow steps become their (resolved) steps, with the flow's
 * name in front, so the spec stays a plain standalone Playwright test.
 */
export function flattenFlows(actions: Action[], prefix = ''): Action[] {
  return actions.flatMap((a) => {
    if (a.type !== 'useFlow') return prefix ? [{ ...a, name: `${prefix} › ${a.name || describeAction(a)}` }] : [a];
    if (a.disabled) return [];
    if (!a.steps) return [{ ...a }];
    return flattenFlows(a.steps.map((s) => (a.always ? { ...s, always: true } : s)), prefix ? `${prefix} › ${a.flowName}` : a.flowName);
  });
}
