/**
 * Single sign-on plugs into healwright's sign-in through connectors. A
 * connector knows one identity provider (IdP): how to send someone there and
 * how to turn what comes back into an ExternalIdentity. Everything after that
 * (who may sign in, linking to an existing account, sessions, the audit trail)
 * is shared and lives in SsoService.
 *
 * OIDC ships (Google, Microsoft Entra ID and any standard issuer such as Okta,
 * Auth0 or Keycloak). SAML fits the same interface: its beginLogin returns the
 * IdP URL with a SAMLRequest, and completeLogin reads the POSTed SAMLResponse
 * from `params` (the callback route accepts GET and POST).
 */

export type SsoKind = 'oidc' | 'saml' | (string & {});

/** Who the IdP says signed in. */
export interface ExternalIdentity {
  /** Stable, unique per IdP, e.g. "oidc:https://accounts.google.com|1234". Stored on the user. */
  subject: string;
  /** Lower-cased email, when the IdP sent one. */
  email?: string;
  /**
   * True only when the IdP vouches that this person controls the email. Only a
   * verified email may link to an existing account or pass a domain rule.
   */
  emailVerified: boolean;
  name?: string;
  /** The IdP-side organisation: Google Workspace domain (hd), Entra tenant id (tid). Informational. */
  organization?: string;
}

/** What a connector needs to send someone to the IdP. */
export interface BeginLogin {
  /** Opaque value the connector must get back unchanged (OIDC state / SAML RelayState). */
  state: string;
  /** Absolute URL of this connector's callback on the studio. */
  redirectUri: string;
}

export interface BeginResult {
  /** Where to send the browser. */
  url: string;
  /** Kept server-side until the callback (OIDC nonce and PKCE verifier, SAML request id). Never sent to the browser. */
  secrets: Record<string, string>;
}

export interface CompleteLogin {
  /** Query string or POST body of the callback, as strings. */
  params: Record<string, string | undefined>;
  redirectUri: string;
  /** What beginLogin returned in `secrets`. */
  secrets: Record<string, string>;
}

export interface SsoConnector {
  /** URL-safe id, unique within a tenant: "google", "microsoft", "okta". */
  readonly id: string;
  readonly kind: SsoKind;
  /** Button text: "Google", "Microsoft". */
  readonly label: string;
  beginLogin(b: BeginLogin): Promise<BeginResult>;
  /** Throws SsoError with a message safe to show the person when sign-in fails. */
  completeLogin(c: CompleteLogin): Promise<ExternalIdentity>;
}

export class SsoError extends Error {
  /** `code` goes into the redirect back to the studio (?sso_error=code) and the audit trail. */
  constructor(readonly code: string, message: string) { super(message); }
}

/** Who may sign in through SSO, and what happens to people the studio has not seen yet. */
export interface SsoPolicy {
  /**
   * Email domains (verified email) allowed to sign in and get an account on
   * first visit, e.g. ["example.com"]. Empty: only people an admin already
   * added (by email) or who signed in before may sign in.
   */
  allowedDomains?: string[];
  /** Emails that become tenant admins when their account is created through SSO. */
  admins?: string[];
}

/**
 * Short-lived state between "send to IdP" and "IdP sent them back" (and the
 * one-time codes of the extension sign-in). In memory by default; a hosted,
 * multi-instance deployment passes a shared one (Redis, the database).
 */
export interface SsoStateStore {
  put(key: string, value: unknown, ttlMs: number): void | Promise<void>;
  /** Returns and deletes. */
  take<T>(key: string): T | undefined | Promise<T | undefined>;
}

export class MemoryStateStore implements SsoStateStore {
  private m = new Map<string, { v: unknown; exp: number }>();
  constructor(private max = 10_000) {}
  put(key: string, value: unknown, ttlMs: number) {
    const now = Date.now();
    if (this.m.size >= this.max) for (const [k, e] of this.m) if (e.exp < now || this.m.size >= this.max) this.m.delete(k); else break;
    this.m.set(key, { v: value, exp: now + ttlMs });
  }
  take<T>(key: string) {
    const e = this.m.get(key);
    this.m.delete(key);
    return e && e.exp >= Date.now() ? e.v as T : undefined;
  }
}
