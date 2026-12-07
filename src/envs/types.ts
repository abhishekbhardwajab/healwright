import type { Sealed } from '../store/crypto.js';

/**
 * Environment profiles: the same recorded test, run against dev, staging or
 * production without editing it.
 *
 * A profile belongs to one workspace. It holds a base URL (the origin the test
 * was recorded on is swapped for it), plain variables (merged over the test's
 * own ${name} variables) and secrets (filled into masked steps, e.g. a
 * password, sealed at rest and never sent back to the browser).
 */
export interface Environment {
  id: string;
  workspaceId: string;
  name: string;
  /** e.g. https://staging.example.com. Empty = run on the recorded site. */
  baseUrl?: string;
  variables: Record<string, string>;
  /** Sealed { environmentId, workspaceId, secrets }. */
  secrets?: Sealed;
  /** Name -> hint ("••••a1b2") for the UI. */
  secretHints: Record<string, string>;
  /** Shown as a coloured chip (e.g. red for production). */
  color?: EnvColor;
  /** Picked when a run names no environment. One per workspace. */
  isDefault?: boolean;
  /**
   * Guard rail for production-like environments: runs must say so explicitly
   * (confirm), and only workspace owners may change the profile.
   */
  protected?: boolean;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export const ENV_COLORS = ['slate', 'blue', 'green', 'amber', 'red', 'violet'] as const;
export type EnvColor = (typeof ENV_COLORS)[number];

export type PublicEnvironment = Omit<Environment, 'secrets'>;

export const publicEnvironment = (e: Environment): PublicEnvironment => {
  const { secrets: _s, ...rest } = e;
  return rest;
};

/** What a run needs from a profile, after secrets are opened. */
export interface ResolvedEnvironment {
  id: string;
  name: string;
  baseUrl?: string;
  variables: Record<string, string>;
  secrets: Record<string, string>;
  protected?: boolean;
}

export const ENV_LIMITS = { perWorkspace: 20, variables: 100, secrets: 50, name: 40, value: 2000 } as const;
const NAME = /^[A-Za-z0-9][\w .-]{0,39}$/;
const VAR = /^[A-Za-z_][\w.]{0,63}$/;

export class EnvironmentError extends Error {}

export function checkEnvName(name: unknown): string {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!NAME.test(n)) throw new EnvironmentError('Name the environment with letters, numbers, spaces, dots or dashes (up to 40), e.g. "staging"');
  return n;
}

export function checkBaseUrl(u: unknown): string | undefined {
  if (u === undefined || u === null || u === '') return undefined;
  if (typeof u !== 'string') throw new EnvironmentError('Base URL must be text');
  let url: URL;
  try { url = new URL(u.trim()); } catch { throw new EnvironmentError(`Base URL is not a URL: ${u}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new EnvironmentError('Base URL must start with http:// or https://');
  if (url.username || url.password) throw new EnvironmentError('Put credentials in secrets, not in the base URL');
  return url.origin;
}

export function checkVariables(v: unknown, what: 'variables' | 'secrets'): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new EnvironmentError(`${what} must be an object of name: value`);
  const out: Record<string, string> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  const max = what === 'variables' ? ENV_LIMITS.variables : ENV_LIMITS.secrets;
  if (entries.length > max) throw new EnvironmentError(`At most ${max} ${what} per environment`);
  for (const [k, val] of entries) {
    if (!VAR.test(k)) throw new EnvironmentError(`"${k}" is not a valid name: use letters, numbers, _ and . (start with a letter)`);
    if (typeof val !== 'string') throw new EnvironmentError(`${what}.${k} must be text`);
    if (val.length > ENV_LIMITS.value) throw new EnvironmentError(`${what}.${k} is too long`);
    out[k] = val;
  }
  return out;
}
