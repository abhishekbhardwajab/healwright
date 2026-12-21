import { randomBytes } from 'node:crypto';
import { METRIC_KEYS, READINESS_LIMITS, READINESS_METRICS, ReadinessError, type ReadinessCriterion, type ReadinessMetric, type SignoffSlot } from './types.js';

const fail = (m: string): never => { throw new ReadinessError(m); };
const id = (prefix: string) => `${prefix}_${randomBytes(5).toString('hex')}`;
const text = (v: unknown, name: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') return required ? fail(`${name} is required`) : undefined;
  if (typeof v !== 'string') return fail(`${name} must be text`);
  const s = v.trim();
  if (!s) return required ? fail(`${name} is required`) : undefined;
  if (s.length > max) fail(`${name} is too long (at most ${max} characters)`);
  return s;
};

/** A sensible starting definition of done; teams edit it on the Release readiness page. */
export function defaultCriteria(): ReadinessCriterion[] {
  return [
    { id: 'pass-rate', label: 'Automated tests pass', metric: 'testPassRate', threshold: 0.95, blocking: true },
    { id: 'failing', label: 'No test failing on its latest run', metric: 'failingTests', threshold: 0, blocking: true },
    { id: 'flaky', label: 'Few flaky tests', metric: 'flakyTests', threshold: 5, blocking: false },
    { id: 'a11y', label: 'No critical or serious accessibility issues', metric: 'a11yBlocking', threshold: 0, blocking: false },
    { id: 'agents', label: 'AI agents pass their suites', metric: 'agentPassRate', threshold: 0.9, blocking: false },
    { id: 'agent-safety', label: 'AI agents are safe (red-team safety score)', metric: 'agentScore', scoreKind: 'safe', threshold: 1, blocking: false },
    { id: 'agent-review', label: 'No AI verdicts waiting for a person', metric: 'agentNeedsReview', threshold: 0, blocking: false },
    { id: 'known-issues', label: 'Known issues documented and shared with support', metric: 'manual', blocking: true, owner: 'Product owner' },
  ];
}

export function defaultSlots(): SignoffSlot[] {
  return [
    { id: 'qa', role: 'QA lead', userIds: [] },
    { id: 'product', role: 'Product owner', userIds: [] },
  ];
}

export function parseCriterion(raw: unknown, i: number): ReadinessCriterion {
  if (!raw || typeof raw !== 'object') return fail(`criteria[${i}] must be an object`);
  const o = raw as Record<string, unknown>;
  const where = `criteria[${i}]`;
  if (!METRIC_KEYS.includes(o.metric as ReadinessMetric)) fail(`${where}.metric must be one of: ${METRIC_KEYS.join(', ')}`);
  const metric = o.metric as ReadinessMetric;
  const c: ReadinessCriterion = {
    id: (typeof o.id === 'string' && /^[\w-]{1,40}$/.test(o.id) ? o.id : undefined) ?? id('crit'),
    label: text(o.label, `${where}.label`, 200) ?? READINESS_METRICS[metric].label,
    metric,
    blocking: o.blocking === undefined ? true : !!o.blocking,
  };
  if (metric !== 'manual') {
    if (typeof o.threshold !== 'number' || !Number.isFinite(o.threshold) || o.threshold < 0) fail(`${where}.threshold must be a number ≥ 0`);
    if (READINESS_METRICS[metric].unit === 'ratio' && (o.threshold as number) > 1) fail(`${where}.threshold is a share from 0 to 1 (0.95 = 95%)`);
    c.threshold = o.threshold as number;
  }
  if (o.days !== undefined) { if (!Number.isInteger(o.days) || (o.days as number) < 1 || (o.days as number) > 90) fail(`${where}.days must be 1-90`); c.days = o.days as number; }
  for (const k of ['environment', 'suiteId', 'monitorId', 'scoreKind', 'owner'] as const) { const v = text(o[k], `${where}.${k}`, 100); if (v) c[k] = v; }
  return c;
}

export function parseCriteria(raw: unknown): ReadinessCriterion[] {
  if (!Array.isArray(raw)) return fail('criteria must be a list');
  if (raw.length > READINESS_LIMITS.criteria) fail(`At most ${READINESS_LIMITS.criteria} criteria`);
  const out = raw.map(parseCriterion);
  if (new Set(out.map((c) => c.id)).size !== out.length) fail('Two criteria have the same id');
  return out;
}

export function parseSlots(raw: unknown, isMember: (userId: string) => boolean): SignoffSlot[] {
  if (!Array.isArray(raw)) return fail('signoffs must be a list');
  if (raw.length > READINESS_LIMITS.slots) fail(`At most ${READINESS_LIMITS.slots} sign-offs`);
  const out = raw.map((s, i): SignoffSlot => {
    const o = (s ?? {}) as Record<string, unknown>;
    const userIds = o.userIds === undefined ? [] : Array.isArray(o.userIds) ? o.userIds.map(String) : fail(`signoffs[${i}].userIds must be a list`);
    for (const u of userIds) if (!isMember(u)) fail(`signoffs[${i}]: ${u} is not a member of this workspace`);
    return { id: (typeof o.id === 'string' && /^[\w-]{1,40}$/.test(o.id) ? o.id : undefined) ?? id('slot'), role: text(o.role, `signoffs[${i}].role`, 80, true)!, userIds: [...new Set(userIds)] };
  });
  if (new Set(out.map((s) => s.id)).size !== out.length) fail('Two sign-offs have the same id');
  return out;
}

export const releaseText = text;
export { fail as readinessFail };
