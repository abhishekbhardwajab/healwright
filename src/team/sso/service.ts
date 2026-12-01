import { createHash, randomBytes } from 'node:crypto';
import { newId } from '../../model/actions.js';
import type { TeamStore } from '../../store/Store.js';
import { LOCAL_USER_ID, sha256 } from '../auth.js';
import type { User } from '../types.js';
import { MemoryStateStore, SsoError, type ExternalIdentity, type SsoConnector, type SsoPolicy, type SsoStateStore } from './types.js';

/**
 * The shared half of single sign-on: starting and finishing a sign-in with any
 * connector, deciding who may get in, and linking identities to accounts.
 *
 * One SsoService serves one tenant, like a Store. A hosted deployment builds
 * one per tenant (from that tenant's connectors and policy) next to its Store,
 * and passes a shared SsoStateStore when it runs more than one instance.
 */
export interface SsoServiceOptions {
  connectors: SsoConnector[];
  policy?: SsoPolicy;
  state?: SsoStateStore;
  /** Base URL people reach the studio at (https://healwright.example.com). Default: taken from each request. */
  publicUrl?: string;
}

/** A sign-in started from the Chrome extension: the result goes back to the extension, not into a cookie. */
export interface ExtensionClient {
  /** https://<extension-id>.chromiumapp.org/… (chrome.identity.getRedirectURL()). */
  redirectUri: string;
  /** The extension's own state, returned unchanged. */
  state: string;
  /** PKCE S256 challenge; the extension proves the verifier when it redeems the code. */
  codeChallenge: string;
}

export interface Pending {
  connectorId: string;
  secrets: Record<string, string>;
  returnTo: string;
  ext?: ExtensionClient;
}

interface ExtensionCode { userId: string; connectorId: string; redirectUri: string; codeChallenge: string }

export const SSO_STATE_TTL_MS = 10 * 60_000;
export const SSO_CODE_TTL_MS = 2 * 60_000;
/** Sign-ins from the extension get an API token valid this long; the extension signs in again after. */
export const EXTENSION_TOKEN_TTL_MS = 30 * 24 * 3600_000;

const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1);

/** Only same-site paths: "/x?y", never "//evil.example" or "/\evil". */
export function safeReturnTo(v: unknown): string {
  const s = typeof v === 'string' ? v : '';
  return /^\/(?![/\\])[^\s]*$/.test(s) && s.length <= 1000 ? s : '/';
}

export class SsoService {
  readonly state: SsoStateStore;
  private byId: Map<string, SsoConnector>;

  constructor(readonly store: TeamStore, readonly opts: SsoServiceOptions) {
    this.state = opts.state ?? new MemoryStateStore();
    this.byId = new Map();
    for (const c of opts.connectors) {
      if (this.byId.has(c.id)) throw new Error(`Two SSO connectors share the id "${c.id}"`);
      this.byId.set(c.id, c);
    }
  }

  get enabled() { return this.byId.size > 0; }

  /** For the sign-in page: which buttons to show. */
  list() { return [...this.byId.values()].map((c) => ({ id: c.id, label: c.label, kind: c.kind })); }

  connector(id: string) {
    const c = this.byId.get(id);
    if (!c) throw new SsoError('unknown_provider', 'This sign-in option is not set up');
    return c;
  }

  redirectUri(baseUrl: string, id: string) {
    return `${(this.opts.publicUrl ?? baseUrl).replace(/\/$/, '')}/api/auth/sso/${encodeURIComponent(id)}/callback`;
  }

  /** Returns where to send the browser, and the state value the browser must bring back (web sign-ins bind it to a cookie). */
  async begin(id: string, baseUrl: string, o: { returnTo?: string; ext?: ExtensionClient } = {}) {
    const c = this.connector(id);
    const state = randomBytes(24).toString('base64url');
    const r = await c.beginLogin({ state, redirectUri: this.redirectUri(baseUrl, id) });
    await this.state.put(`state:${state}`, { connectorId: id, secrets: r.secrets, returnTo: safeReturnTo(o.returnTo), ext: o.ext } satisfies Pending, SSO_STATE_TTL_MS);
    return { url: r.url, state };
  }

  /**
   * Step 1 of the callback: finds (and uses up) the sign-in this callback
   * belongs to. `cookieState` is the state the browser kept in a cookie when it
   * started (login CSRF protection); extension sign-ins are bound by PKCE instead.
   */
  async resume(id: string, params: Record<string, string | undefined>, cookieState: string | undefined): Promise<Pending> {
    const state = params.state ?? params.RelayState ?? '';
    const pending = state ? await this.state.take<Pending>(`state:${state}`) : undefined;
    if (!pending || pending.connectorId !== id) throw new SsoError('expired', 'This sign-in link has expired or was already used; start again');
    if (!pending.ext && cookieState !== state) throw new SsoError('state_mismatch', 'This sign-in was started in another browser; start again');
    return pending;
  }

  /** Step 2: checks the provider's answer and finds or creates the account. */
  async finish(pending: Pending, baseUrl: string, params: Record<string, string | undefined>) {
    const id = pending.connectorId;
    const identity = await this.connector(id).completeLogin({ params, redirectUri: this.redirectUri(baseUrl, id), secrets: pending.secrets });
    return { ...this.provision(identity), identity };
  }

  /**
   * Who gets in:
   *  1. someone who signed in with this identity before;
   *  2. else, by verified email, an account an admin already added (or a local
   *     account), which is then linked to this identity;
   *  3. else, with a verified email in an allowed domain or on the admin list,
   *     a new account (no workspace access until an owner adds them).
   * Everyone else is refused. Unverified emails never link or create.
   */
  provision(identity: ExternalIdentity): { user: User; created: boolean; linked: boolean } {
    const s = this.store;
    const policy = this.opts.policy ?? {};
    let user = s.findUserBySubject(identity.subject);
    if (user) {
      if (user.disabled) throw new SsoError('account_disabled', 'Your account is disabled; ask an administrator');
      return { user, created: false, linked: false };
    }
    const email = identity.email;
    if (email) {
      const existing = s.findUserByEmail(email);
      if (existing && existing.id !== LOCAL_USER_ID) {
        if (!identity.emailVerified) throw new SsoError('email_not_verified', 'Your identity provider did not confirm your email address, so it cannot be linked to your account');
        if (existing.disabled) throw new SsoError('account_disabled', 'Your account is disabled; ask an administrator');
        user = s.saveUser({ ...existing, identities: [...new Set([...(existing.identities ?? []), identity.subject])] });
        return { user, created: false, linked: true };
      }
    }
    const admins = (policy.admins ?? []).map((a) => a.toLowerCase());
    const domains = (policy.allowedDomains ?? []).map((d) => d.toLowerCase().replace(/^@/, ''));
    if (!email || !identity.emailVerified) throw new SsoError('email_not_verified', 'Your identity provider did not confirm your email address; ask an administrator to add you');
    const isAdmin = admins.includes(email);
    if (!isAdmin && !domains.includes(domainOf(email))) throw new SsoError('not_invited', 'You do not have an account here yet. Ask an administrator to add you.');
    user = s.saveUser({
      id: newId('user'), name: (identity.name ?? email.split('@')[0]).slice(0, 80), email,
      identities: [identity.subject], admin: isAdmin, createdAt: Date.now(),
    });
    return { user, created: true, linked: false };
  }

  /** One-time code the extension trades (with its PKCE verifier) for an API token. */
  async issueExtensionCode(userId: string, connectorId: string, ext: ExtensionClient) {
    const code = randomBytes(32).toString('base64url');
    await this.state.put(`code:${sha256(code)}`, { userId, connectorId, redirectUri: ext.redirectUri, codeChallenge: ext.codeChallenge } satisfies ExtensionCode, SSO_CODE_TTL_MS);
    return code;
  }

  async redeemExtensionCode(code: string, verifier: string, redirectUri: string) {
    const rec = code ? await this.state.take<ExtensionCode>(`code:${sha256(code)}`) : undefined;
    if (!rec) throw new SsoError('invalid_grant', 'This sign-in code is invalid or has expired; sign in again');
    const challenge = createHash('sha256').update(String(verifier)).digest('base64url');
    if (rec.redirectUri !== redirectUri || challenge !== rec.codeChallenge) throw new SsoError('invalid_grant', 'This sign-in code does not belong to this extension');
    const user = this.store.getUser(rec.userId);
    if (!user || user.disabled) throw new SsoError('account_disabled', 'Your account is disabled; ask an administrator');
    return { user, connectorId: rec.connectorId };
  }
}
