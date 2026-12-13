import type { TestQuarantine } from './actions.js';

/** Max length of a quarantine reason. */
export const QUARANTINE_REASON_MAX = 300;

/**
 * Checks a quarantine marker read from a test file or a request. Returns
 * undefined for null/absent, throws on anything that is not a plain marker.
 */
export function sanitizeQuarantine(v: unknown): TestQuarantine | undefined {
  if (v === undefined || v === null || v === false) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('quarantine must be an object like { "reason": "...", "at": 1700000000000 }');
  const q = v as Record<string, unknown>;
  if (q.reason !== undefined && typeof q.reason !== 'string') throw new Error('quarantine.reason must be text');
  if (q.by !== undefined && typeof q.by !== 'string') throw new Error('quarantine.by must be text');
  const at = typeof q.at === 'number' && Number.isFinite(q.at) && q.at > 0 ? q.at : Date.now();
  const reason = typeof q.reason === 'string' ? q.reason.trim().slice(0, QUARANTINE_REASON_MAX) : '';
  const by = typeof q.by === 'string' ? q.by.slice(0, 128) : '';
  return { ...(reason ? { reason } : {}), ...(by ? { by } : {}), at };
}
