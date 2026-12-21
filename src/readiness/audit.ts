import { createHash } from 'node:crypto';
import type { AuditEntry } from './types.js';

/**
 * Hash-chained audit trail. Each entry stores the previous entry's hash and
 * its own hash over its content plus that link, so changing, removing or
 * reordering any past entry breaks every hash after it. Anyone with an export
 * can re-check it (`verifyAudit`, or the recipe in docs/READINESS.md).
 *
 * This shows tampering with exports and the data file; it does not stop an
 * administrator with write access from rewriting the whole chain. For that,
 * ship entries to write-once storage as well (see the docs).
 */

/** JSON with object keys sorted at every level, so the same content always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function hashEntry(e: Omit<AuditEntry, 'hash'>): string {
  const { workspaceId, seq, at, actorId, actorName, action, targetType, targetId, summary, details, prevHash } = e;
  return sha256(canonicalJson({ workspaceId, seq, at, actorId, actorName, action, targetType, targetId, summary, details, prevHash }));
}

/** The next link after `prev` (undefined for the first entry). */
export function chain(prev: AuditEntry | undefined, e: Omit<AuditEntry, 'seq' | 'prevHash' | 'hash'>): AuditEntry {
  const base = { ...e, seq: (prev?.seq ?? 0) + 1, prevHash: prev?.hash ?? '' };
  return { ...base, hash: hashEntry(base) };
}

export interface AuditVerification {
  ok: boolean;
  checked: number;
  /** First entry that does not match, with why. */
  brokenAt?: { seq: number; reason: string };
  /** The chain starts after older entries were archived (its first prevHash is not empty). */
  startsAfterArchive: boolean;
  /** Hash of the newest entry: write it down (or publish it) to pin the trail. */
  head?: string;
}

/** Checks entries in seq order, oldest first. */
export function verifyAudit(entries: AuditEntry[]): AuditVerification {
  let prev: AuditEntry | undefined;
  for (const e of entries) {
    if (prev && e.seq !== prev.seq + 1) return { ok: false, checked: entries.indexOf(e), brokenAt: { seq: e.seq, reason: `entry ${prev.seq + 1} is missing` }, startsAfterArchive: !!entries[0]?.prevHash };
    if (prev && e.prevHash !== prev.hash) return { ok: false, checked: entries.indexOf(e), brokenAt: { seq: e.seq, reason: 'does not link to the entry before it' }, startsAfterArchive: !!entries[0]?.prevHash };
    if (hashEntry(e) !== e.hash) return { ok: false, checked: entries.indexOf(e), brokenAt: { seq: e.seq, reason: 'its content was changed after it was written' }, startsAfterArchive: !!entries[0]?.prevHash };
    prev = e;
  }
  return { ok: true, checked: entries.length, startsAfterArchive: !!entries[0]?.prevHash && entries[0].seq > 1, head: prev?.hash };
}

const csvCell = (v: unknown) => {
  let s = v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  // Spreadsheet formula injection: a cell starting with = + - @ runs as a formula in Excel.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function auditCsv(entries: AuditEntry[]): string {
  const cols: Array<keyof AuditEntry> = ['seq', 'at', 'actorName', 'actorId', 'action', 'targetType', 'targetId', 'summary', 'details', 'prevHash', 'hash'];
  const rows = entries.map((e) => cols.map((c) => csvCell(c === 'at' ? new Date(e.at).toISOString() : e[c])).join(','));
  return [cols.join(','), ...rows].join('\r\n') + '\r\n';
}
