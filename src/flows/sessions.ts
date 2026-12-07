import { createHash } from 'node:crypto';

/**
 * Saved sign-in for shared steps marked "reuse session": after the flow passes,
 * the browser's cookies, local storage and session storage are kept here, and
 * a later run that starts with the same flow starts signed in instead.
 *
 * In memory only (never written to disk), scoped by workspace, and short-lived.
 * A run that used a saved session and then failed drops it, so the next run
 * signs in for real.
 */
export interface SavedSession {
  storageState: { cookies: unknown[]; origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }> };
  /** origin -> sessionStorage entries */
  sessionStorage: Record<string, Record<string, string>>;
  /** Page the flow ended on: a reusing run opens it. */
  url: string;
  savedAt: number;
  expiresAt: number;
}

export const DEFAULT_SESSION_TTL_MINUTES = 15;
const MAX_ENTRIES = 200;

export class SessionCache {
  private entries = new Map<string, SavedSession>();
  constructor(private now: () => number = Date.now) {}

  /** Same workspace, same flow, same filled-in steps and same variables -> same sign-in. */
  static key(parts: { workspaceId: string; flowId: string; steps: unknown; variables: Record<string, string> }): string {
    return `${parts.workspaceId}:${createHash('sha256').update(JSON.stringify([parts.flowId, parts.steps, Object.entries(parts.variables).sort()])).digest('hex')}`;
  }

  get(key: string): SavedSession | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) { this.entries.delete(key); return undefined; }
    return e;
  }

  set(key: string, s: Omit<SavedSession, 'savedAt' | 'expiresAt'>, ttlMinutes = DEFAULT_SESSION_TTL_MINUTES) {
    const now = this.now();
    this.entries.delete(key);
    this.entries.set(key, { ...s, savedAt: now, expiresAt: now + Math.max(1, ttlMinutes) * 60_000 });
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }

  drop(key: string) { this.entries.delete(key); }
  /** Forget every saved sign-in of one workspace. Returns how many. */
  clearWorkspace(workspaceId: string): number {
    let n = 0;
    for (const k of [...this.entries.keys()]) if (k.startsWith(workspaceId + ':')) { this.entries.delete(k); n++; }
    return n;
  }
  countWorkspace(workspaceId: string): number { return [...this.entries.keys()].filter((k) => k.startsWith(workspaceId + ':') && this.get(k)).length; }
  clear() { this.entries.clear(); }
  get size() { return this.entries.size; }
}
