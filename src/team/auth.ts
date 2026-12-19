import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { newId } from '../model/actions.js';
import type { TeamStore } from '../store/Store.js';
import type { AuthToken, User } from './types.js';

/**
 * Sign-in is pluggable. An AuthProvider turns a request (HTTP or the WebSocket
 * upgrade) into a Principal, or null when nobody is signed in. Three providers
 * ship:
 *
 *  - none:  single-user local mode (the default). Everyone who can reach the
 *           studio is the built-in local user. STUDIO_TOKEN still gates access.
 *  - local: email + password accounts kept in the Store, with browser session
 *           cookies and personal API tokens.
 *  - sso:   single sign-on with Google, Microsoft or any OIDC provider, built
 *           in (src/team/sso). Sign-in pages set the same session cookie as
 *           local accounts; SSO can also be added to local mode, next to passwords.
 *  - proxy: an authenticating reverse proxy (oauth2-proxy, Cloudflare Access,
 *           an ALB with OIDC...) passes the user's email in a header.
 *
 * Personal API tokens (Authorization: Bearer hwt_...) work with every mode but none.
 */
export type AuthMode = 'none' | 'local' | 'sso' | 'proxy';
export const AUTH_MODES: AuthMode[] = ['none', 'local', 'sso', 'proxy'];

export interface Principal {
  user: User;
  via: 'local-user' | 'session' | 'api-token' | 'proxy';
  tokenId?: string;
  /** Set when the caller signed in with a limited token (see AuthToken.scope). */
  scope?: AuthToken['scope'];
}

export interface AuthOptions {
  /** Also accept tokens limited to this job. Without it, limited tokens are refused (deny by default). */
  scope?: 'grid';
}

export interface AuthProvider {
  readonly mode: AuthMode;
  authenticate(req: IncomingMessage, opts?: AuthOptions): Principal | null;
}

export const SESSION_COOKIE = 'hw_session';
export const SESSION_TTL_MS = 14 * 24 * 3600_000;
export const INVITE_TTL_MS = 7 * 24 * 3600_000;
export const LOCAL_USER_ID = 'local';

// --- secrets -------------------------------------------------------------------------

export const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');
export const randomSecret = (prefix = '') => prefix + randomBytes(32).toString('base64url');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export function verifyPassword(password: string, stored: string): boolean {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const got = scryptSync(password, Buffer.from(salt, 'base64url'), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const scryptAsync = (pw: string, salt: Buffer, len: number, o: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scrypt(pw, salt, len, o, (e, k) => (e ? reject(e) : resolve(k))));

/**
 * Async versions for request handlers: scrypt runs on the libuv thread pool
 * instead of blocking the event loop (a sync check stalls every other request
 * for its whole duration). Same hash format as hashPassword/verifyPassword.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  // Parameters come from the stored hash; refuse absurd ones (memory) rather than trusting them.
  const N = Number(n), R = Number(r), P = Number(p);
  if (!(N >= 2 && N <= 1 << 20 && R >= 1 && R <= 32 && P >= 1 && P <= 16)) return false;
  const got = await scryptAsync(password, Buffer.from(salt, 'base64url'), expected.length, { N, r: R, p: P, maxmem: 256 * N * R + 1024 * 1024 });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Spend the same time as a real check when the account does not exist (no user enumeration by timing). */
const DUMMY_HASH = hashPassword(randomBytes(8).toString('hex'));
export const burnPasswordCheck = (password: string) => { verifyPassword(password, DUMMY_HASH); };
export const burnPasswordCheckAsync = async (password: string) => { await verifyPasswordAsync(password, DUMMY_HASH); };

export function checkPasswordStrength(pw: unknown): string {
  if (typeof pw !== 'string' || pw.length < 10) throw new Error('Password must be at least 10 characters');
  if (pw.length > 200) throw new Error('Password is too long');
  return pw;
}

export function normalizeEmail(e: unknown): string {
  const s = String(e ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 254) throw new Error('Enter a valid email address');
  return s;
}

// --- request helpers -------------------------------------------------------------------

export function readCookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/** Bearer token from the Authorization header, or ?token= on the WebSocket URL (browsers cannot set headers there). */
export function readBearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (h) return h.startsWith('Bearer ') ? h.slice(7).trim() : h.trim();
  if (req.url?.startsWith('/ws')) return new URL(req.url, 'http://x').searchParams.get('token') ?? undefined;
  return undefined;
}

/** Looks up a session cookie or a personal API token in the store. Shared by the local and proxy providers. */
export function tokenPrincipal(store: TeamStore, req: IncomingMessage, opts: AuthOptions = {}): Principal | null {
  const bearer = readBearer(req);
  const cookie = readCookie(req, SESSION_COOKIE);
  for (const [secret, kind] of [[bearer, 'api'], [cookie, 'session']] as const) {
    if (!secret) continue;
    const t = store.findToken(sha256(secret));
    if (!t || t.kind !== kind) continue;
    // A limited token works only where its job is (the grid); everywhere else it is no sign-in at all.
    if (t.scope && t.scope.kind !== opts.scope) continue;
    if (t.expiresAt && t.expiresAt < Date.now()) { store.deleteToken(t.id); continue; }
    const user = store.getUser(t.userId);
    if (!user || user.disabled) continue;
    // Touch at most once a minute so the store is not rewritten on every request.
    if (!t.lastUsedAt || Date.now() - t.lastUsedAt > 60_000) { t.lastUsedAt = Date.now(); store.saveToken(t); }
    return { user, via: kind === 'api' ? 'api-token' : 'session', tokenId: t.id, ...(t.scope ? { scope: t.scope } : {}) };
  }
  return null;
}

export function issueToken(store: TeamStore, userId: string, kind: 'session' | 'api', name?: string, ttlMs?: number, scope?: AuthToken['scope']): { secret: string; id: string; expiresAt?: number } {
  const secret = randomSecret(kind === 'api' ? 'hwt_' : '');
  const id = newId(kind === 'api' ? 'tok' : 'sess');
  const now = Date.now();
  const ttl = ttlMs ?? (kind === 'session' ? SESSION_TTL_MS : undefined);
  const expiresAt = ttl ? now + ttl : undefined;
  store.saveToken({ id, userId, kind, tokenHash: sha256(secret), name, createdAt: now, expiresAt, ...(scope ? { scope } : {}) });
  return { secret, id, expiresAt };
}

// --- providers ---------------------------------------------------------------------------

export class NoAuthProvider implements AuthProvider {
  readonly mode = 'none' as const;
  constructor(private store: TeamStore, private studioToken?: string) {}

  static ensureLocalUser(store: TeamStore): User {
    return store.getUser(LOCAL_USER_ID) ?? store.saveUser({ id: LOCAL_USER_ID, name: 'Local user', admin: true, createdAt: Date.now() });
  }

  authenticate(req: IncomingMessage): Principal | null {
    if (this.studioToken) {
      const t = readBearer(req);
      const ok = !!t && t.length === this.studioToken.length && timingSafeEqual(Buffer.from(t), Buffer.from(this.studioToken));
      if (!ok) return null;
    }
    return { user: NoAuthProvider.ensureLocalUser(this.store), via: 'local-user' };
  }
}

export class LocalAuthProvider implements AuthProvider {
  readonly mode = 'local' as const;
  constructor(private store: TeamStore) {}
  authenticate(req: IncomingMessage, opts?: AuthOptions) { return tokenPrincipal(this.store, req, opts); }
}

/** Built-in single sign-on: sessions and API tokens only; people get a session through /api/auth/sso/... (see SsoService). */
export class SsoAuthProvider implements AuthProvider {
  readonly mode = 'sso' as const;
  constructor(private store: TeamStore) {}
  authenticate(req: IncomingMessage, opts?: AuthOptions) { return tokenPrincipal(this.store, req, opts); }
}

export interface ProxyAuthOptions {
  /** Header carrying the signed-in user's email. Default x-forwarded-email. */
  emailHeader?: string;
  /** Header carrying a display name. Default x-forwarded-user. */
  nameHeader?: string;
  /** When set, requests must carry it in x-auth-proxy-secret; otherwise the identity headers are ignored. */
  secret?: string;
  /** Emails that become tenant admins on first sign-in. When empty, the first user to arrive becomes admin. */
  admins?: string[];
}

export class ProxyAuthProvider implements AuthProvider {
  readonly mode = 'proxy' as const;
  constructor(private store: TeamStore, private opts: ProxyAuthOptions = {}) {}

  authenticate(req: IncomingMessage, opts?: AuthOptions): Principal | null {
    const fromToken = tokenPrincipal(this.store, req, opts);
    if (fromToken) return fromToken;
    if (this.opts.secret) {
      const got = String(req.headers['x-auth-proxy-secret'] ?? '');
      if (got.length !== this.opts.secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(this.opts.secret))) return null;
    }
    const rawEmail = req.headers[(this.opts.emailHeader ?? 'x-forwarded-email').toLowerCase()];
    if (!rawEmail || Array.isArray(rawEmail)) return null;
    let email: string;
    try { email = normalizeEmail(rawEmail); } catch { return null; }
    const subject = `proxy:${email}`;
    let user = this.store.findUserBySubject(subject) ?? this.store.findUserByEmail(email);
    if (!user) {
      const rawName = req.headers[(this.opts.nameHeader ?? 'x-forwarded-user').toLowerCase()];
      const name = (typeof rawName === 'string' && rawName.trim() ? rawName.trim() : email.split('@')[0]).slice(0, 80);
      const admins = (this.opts.admins ?? []).map((a) => a.toLowerCase());
      const admin = admins.length ? admins.includes(email) : !this.store.listUsers().some((u) => u.admin && u.id !== LOCAL_USER_ID);
      user = this.store.saveUser({ id: newId('user'), name, email, subject, admin, createdAt: Date.now() });
    } else if (!user.subject) {
      user = this.store.saveUser({ ...user, subject });
    }
    if (user.disabled) return null;
    return { user, via: 'proxy' };
  }
}
