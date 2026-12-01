/**
 * Talks to a healwright server. Server URL and sign-in are settings, not
 * constants, so the same extension works with a local studio, a team server
 * or a hosted (multi-tenant) one.
 *
 * Sign-in is pluggable: an AuthStrategy adds whatever a request needs:
 *   none   a local studio without a token
 *   token  a personal API token (hwt_…) or the studio's STUDIO_TOKEN
 *   sso    single sign-on (Google, Microsoft, OIDC) through the server, which
 *          hands the extension an expiring API token (see sso.ts)
 */
import type { Action, TestCase } from '../../src/model/actions.js';
import type { SsoSession } from './sso.js';

export type AuthKind = 'none' | 'token' | 'sso';

export interface Settings {
  serverUrl: string;
  auth: AuthKind;
  token?: string;
  /** Set after a single sign-on; its token is what the extension sends. */
  sso?: SsoSession;
  /** Workspace new recordings are saved to. Empty = the server's default for this user. */
  workspaceId?: string;
}

export const DEFAULT_SETTINGS: Settings = { serverUrl: 'http://localhost:3000', auth: 'none' };

export interface AuthStrategy {
  readonly kind: AuthKind | string;
  headers(): Promise<Record<string, string>>;
}

export class NoAuth implements AuthStrategy {
  readonly kind = 'none';
  async headers() { return {}; }
}

export class TokenAuth implements AuthStrategy {
  constructor(private token: string, readonly kind: AuthKind = 'token') {}
  async headers(): Promise<Record<string, string>> { return { Authorization: `Bearer ${this.token}` }; }
}

export function authFor(s: Settings): AuthStrategy {
  if (s.auth === 'sso') return s.sso?.token ? new TokenAuth(s.sso.token, 'sso') : new NoAuth();
  return s.auth === 'token' && s.token ? new TokenAuth(s.token) : new NoAuth();
}

/** What the server's public /api/auth/me says about signing in. */
export interface ServerAuthInfo { mode: string; sso?: Array<{ id: string; label: string; kind: string }> }

export interface RecorderConfig {
  user: { id: string; name: string };
  workspaces: Array<{ id: string; name: string; role?: string; canRecord: boolean }>;
  defaultWorkspaceId: string | null;
}

export interface SaveRecording {
  name: string;
  startUrl?: string;
  viewport: { width: number; height: number };
  actions: Action[];
  recorder: { name: string; version: string };
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Normalizes what a user types: adds http(s)://, drops a trailing slash and any path. */
export function normalizeServerUrl(input: string): string {
  let s = input.trim();
  if (!s) return DEFAULT_SETTINGS.serverUrl;
  if (!/^https?:\/\//i.test(s)) s = (/^(localhost|127\.|\[::1\])/i.test(s) ? 'http://' : 'https://') + s;
  const u = new URL(s);
  return u.origin;
}

export class HealwrightClient {
  constructor(readonly serverUrl: string, private auth: AuthStrategy) {}

  static from(s: Settings) { return new HealwrightClient(normalizeServerUrl(s.serverUrl), authFor(s)); }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.serverUrl + path, {
        method,
        // Never ride on a browser session cookie: the extension signs in with its own credentials.
        credentials: 'omit',
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(await this.auth.headers()) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, `Cannot reach ${this.serverUrl}. Is healwright running there?`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data as { error?: string }).error;
      if (res.status === 401) throw new ApiError(401, this.auth.kind === 'sso' ? 'Your sign-in has expired or was revoked: sign in again in the extension options.' : 'Not signed in: add an API token or sign in, in the extension options.');
      if (res.status === 403 && msg === 'cross-origin request blocked') throw new ApiError(403, 'The server does not allow this extension yet. Add its origin to EXTENSION_ORIGINS on the server.');
      throw new ApiError(res.status, msg ?? `Request failed (${res.status})`);
    }
    return data as T;
  }

  config() { return this.call<RecorderConfig>('GET', '/api/recorder/config'); }

  /** Sign-in options the server offers (public). */
  authInfo() { return this.call<ServerAuthInfo>('GET', '/api/auth/me'); }

  /** Signs out: revokes the token this extension holds. */
  revokeToken(id: string) { return this.call<{ deleted: boolean }>('DELETE', `/api/auth/tokens/${encodeURIComponent(id)}`); }

  saveRecording(workspaceId: string, rec: SaveRecording) {
    return this.call<{ test: TestCase; secrets: string[] }>('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/recordings`, rec);
  }

  /** Where the studio shows a saved test. */
  testUrl(workspaceId: string, testId: string) {
    return `${this.serverUrl}/?workspace=${encodeURIComponent(workspaceId)}&test=${encodeURIComponent(testId)}`;
  }
}
