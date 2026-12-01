import { createHash, randomBytes } from 'node:crypto';
import { JwksCache, JwtError, SUPPORTED_ALGS, verifyJwtSignature, type JwtClaims } from './jwt.js';
import { SsoError, type BeginLogin, type BeginResult, type CompleteLogin, type ExternalIdentity, type SsoConnector } from './types.js';

/**
 * OpenID Connect, authorization code flow with PKCE (S256), state and nonce.
 * The ID token is verified here (signature from the provider's JWKS, issuer,
 * audience, expiry, nonce); the access token is not used.
 */
export interface OidcOptions {
  id: string;
  label: string;
  clientId: string;
  /** Confidential web clients have one (Google, Entra). Sent as client_secret_post. */
  clientSecret?: string;
  /**
   * Expected `iss`. May contain "{tenantid}" for multi-tenant issuers (Entra
   * "common"/"organizations"); it is then filled from the token's `tid` claim.
   * Omit to use the issuer the discovery document names.
   */
  issuer?: string;
  /** Default: issuer + "/.well-known/openid-configuration". Required when issuer is omitted. */
  discoveryUrl?: string;
  /** Default ["openid", "email", "profile"]. */
  scopes?: string[];
  /** Extra authorization request parameters, e.g. { hd: "example.com", prompt: "select_account" }. */
  authParams?: Record<string, string>;
  /**
   * Turns verified claims into an identity. Default: standard OIDC claims. Throw SsoError to refuse.
   * `issuer` is the token's (checked) issuer; `configuredIssuer` may still hold "{tenantid}".
   */
  mapIdentity?: (claims: JwtClaims, issuer: string, configuredIssuer: string) => ExternalIdentity;
  /** Accepted clock difference with the IdP, seconds. Default 120. */
  clockSkewSec?: number;
  fetch?: typeof fetch;
}

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }

const b64url = (b: Buffer) => b.toString('base64url');
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function standardIdentity(claims: JwtClaims, issuer: string): ExternalIdentity {
  const sub = str(claims.sub);
  if (!sub) throw new SsoError('invalid_token', 'The identity provider did not say who signed in');
  const email = str(claims.email)?.toLowerCase();
  return {
    subject: `oidc:${issuer}|${sub}`,
    email,
    emailVerified: !!email && (claims.email_verified === true || claims.email_verified === 'true'),
    name: str(claims.name) ?? ([str(claims.given_name), str(claims.family_name)].filter(Boolean).join(' ') || undefined),
  };
}

export class OidcConnector implements SsoConnector {
  readonly kind = 'oidc' as const;
  readonly id: string;
  readonly label: string;
  private discovery?: { at: number; doc: Discovery; jwks: JwksCache };
  private readonly f: typeof fetch;

  constructor(readonly opts: OidcOptions) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(opts.id)) throw new Error(`SSO connector id "${opts.id}" must be lower-case letters, digits, - or _`);
    if (!opts.clientId) throw new Error(`SSO connector "${opts.id}" needs a client id`);
    if (!opts.issuer && !opts.discoveryUrl) throw new Error(`SSO connector "${opts.id}" needs an issuer or a discovery URL`);
    this.id = opts.id;
    this.label = opts.label;
    this.f = opts.fetch ?? fetch;
  }

  /** Discovery document, cached for an hour. */
  async metadata() {
    if (this.discovery && Date.now() - this.discovery.at < 3600_000) return this.discovery;
    const url = this.opts.discoveryUrl ?? `${this.opts.issuer!.replace(/\/$/, '')}/.well-known/openid-configuration`;
    let doc: Discovery;
    try {
      const res = await this.f(url, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      doc = await res.json() as Discovery;
    } catch (e) {
      throw new SsoError('idp_unreachable', `Could not reach the ${this.label} sign-in service (${(e as Error).message})`);
    }
    for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof doc[k] !== 'string' || !doc[k]) throw new SsoError('idp_misconfigured', `${this.label} discovery document has no ${k}`);
    }
    if (this.opts.issuer && doc.issuer !== this.opts.issuer) throw new SsoError('idp_misconfigured', `${this.label} discovery names issuer ${doc.issuer}, expected ${this.opts.issuer}`);
    this.discovery = { at: Date.now(), doc, jwks: this.discovery?.doc.jwks_uri === doc.jwks_uri ? this.discovery.jwks : new JwksCache(doc.jwks_uri, this.f) };
    return this.discovery;
  }

  async beginLogin(b: BeginLogin): Promise<BeginResult> {
    const { doc } = await this.metadata();
    const verifier = b64url(randomBytes(32));
    const nonce = b64url(randomBytes(16));
    const url = new URL(doc.authorization_endpoint);
    const q = url.searchParams;
    q.set('response_type', 'code');
    q.set('client_id', this.opts.clientId);
    q.set('redirect_uri', b.redirectUri);
    q.set('scope', (this.opts.scopes ?? ['openid', 'email', 'profile']).join(' '));
    q.set('state', b.state);
    q.set('nonce', nonce);
    q.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
    q.set('code_challenge_method', 'S256');
    for (const [k, v] of Object.entries(this.opts.authParams ?? {})) q.set(k, v);
    return { url: url.toString(), secrets: { verifier, nonce } };
  }

  async completeLogin(c: CompleteLogin): Promise<ExternalIdentity> {
    const { params } = c;
    if (params.error) {
      const denied = params.error === 'access_denied';
      throw new SsoError(denied ? 'access_denied' : 'idp_error', denied ? 'Sign-in was cancelled' : `${this.label} refused the sign-in: ${String(params.error_description ?? params.error).slice(0, 200)}`);
    }
    if (!params.code) throw new SsoError('invalid_request', 'The sign-in response had no code');
    const { doc, jwks } = await this.metadata();

    const form = new URLSearchParams({ grant_type: 'authorization_code', code: params.code, redirect_uri: c.redirectUri, code_verifier: c.secrets.verifier ?? '', client_id: this.opts.clientId });
    if (this.opts.clientSecret) form.set('client_secret', this.opts.clientSecret);
    let tok: { id_token?: string; error?: string; error_description?: string };
    try {
      const res = await this.f(doc.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form });
      tok = await res.json() as typeof tok;
      if (!res.ok) throw new SsoError('token_exchange_failed', `${this.label} did not accept the sign-in code (${tok.error ?? res.status})`);
    } catch (e) {
      if (e instanceof SsoError) throw e;
      throw new SsoError('idp_unreachable', `Could not reach the ${this.label} sign-in service`);
    }
    if (!tok.id_token) throw new SsoError('invalid_token', `${this.label} did not return an ID token`);

    let claims: JwtClaims;
    try { claims = await verifyJwtSignature(tok.id_token, jwks, SUPPORTED_ALGS); }
    catch (e) { throw new SsoError('invalid_token', e instanceof JwtError ? e.message : 'The ID token could not be verified'); }
    const issuer = this.checkClaims(claims, doc.issuer, c.secrets.nonce);
    return (this.opts.mapIdentity ?? standardIdentity)(claims, issuer, this.opts.issuer ?? doc.issuer);
  }

  /** Issuer, audience, time and nonce checks (OIDC Core 3.1.3.7). Returns the concrete issuer. */
  private checkClaims(claims: JwtClaims, discoveredIssuer: string, nonce: string | undefined): string {
    const bad = (m: string) => new SsoError('invalid_token', m);
    let expectedIss = this.opts.issuer ?? discoveredIssuer;
    if (expectedIss.includes('{tenantid}')) {
      const tid = str(claims.tid);
      if (!tid || !/^[0-9a-f-]{36}$/i.test(tid)) throw bad('The ID token has no tenant id');
      expectedIss = expectedIss.replace('{tenantid}', tid);
    }
    if (claims.iss !== expectedIss) throw bad('The ID token comes from an unexpected issuer');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.opts.clientId)) throw bad('The ID token is for another application');
    if (aud.length > 1 && claims.azp !== this.opts.clientId) throw bad('The ID token is for another application');
    const now = Math.floor(Date.now() / 1000);
    const skew = this.opts.clockSkewSec ?? 120;
    if (typeof claims.exp !== 'number' || claims.exp < now - skew) throw bad('The ID token has expired');
    if (typeof claims.iat === 'number' && claims.iat > now + skew) throw bad('The ID token is from the future; check the server clock');
    if (typeof claims.nbf === 'number' && claims.nbf > now + skew) throw bad('The ID token is not valid yet');
    if (!nonce || claims.nonce !== nonce) throw bad('The ID token does not belong to this sign-in (nonce)');
    return expectedIss;
  }
}

// --- presets ---------------------------------------------------------------------------

export interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  /** Google Workspace domain(s). People from other domains (and personal Gmail) are refused. */
  hostedDomains?: string[];
  id?: string;
  label?: string;
  /** For tests and private deployments. Default https://accounts.google.com. */
  issuer?: string;
  fetch?: typeof fetch;
}

export function googleConnector(o: GoogleOptions): OidcConnector {
  const domains = (o.hostedDomains ?? []).map((d) => d.toLowerCase());
  return new OidcConnector({
    id: o.id ?? 'google', label: o.label ?? 'Google', clientId: o.clientId, clientSecret: o.clientSecret,
    issuer: o.issuer ?? 'https://accounts.google.com', fetch: o.fetch,
    // hd hints the account chooser; the claim check below is what enforces it.
    authParams: { prompt: 'select_account', ...(domains.length === 1 ? { hd: domains[0] } : {}) },
    mapIdentity(claims, issuer) {
      const id = standardIdentity(claims, issuer);
      const hd = str(claims.hd)?.toLowerCase();
      if (domains.length && (!hd || !domains.includes(hd))) throw new SsoError('domain_not_allowed', `Sign in with your ${domains.join(' or ')} Google account`);
      return { ...id, organization: hd };
    },
  });
}

export interface MicrosoftOptions {
  clientId: string;
  clientSecret: string;
  /**
   * Entra tenant: a tenant id or domain (single tenant, recommended), or
   * "organizations" / "common" for any work account. Default "organizations".
   */
  tenant?: string;
  /** With a multi-tenant setting: only these tenant ids may sign in, and their emails are trusted. */
  allowedTenants?: string[];
  id?: string;
  label?: string;
  /** For national clouds and tests. Default https://login.microsoftonline.com. */
  authority?: string;
  fetch?: typeof fetch;
}

/** Personal Microsoft accounts (outlook.com, hotmail.com) sign in through this tenant. */
export const MICROSOFT_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

export function microsoftConnector(o: MicrosoftOptions): OidcConnector {
  const authority = (o.authority ?? 'https://login.microsoftonline.com').replace(/\/$/, '');
  const tenant = o.tenant ?? 'organizations';
  const allowed = (o.allowedTenants ?? []).map((t) => t.toLowerCase());
  return new OidcConnector({
    id: o.id ?? 'microsoft', label: o.label ?? 'Microsoft', clientId: o.clientId, clientSecret: o.clientSecret, fetch: o.fetch,
    // The discovery document of a specific tenant names its own issuer; "organizations"/"common" name a {tenantid} template.
    discoveryUrl: `${authority}/${encodeURIComponent(tenant)}/v2.0/.well-known/openid-configuration`,
    authParams: { prompt: 'select_account' },
    mapIdentity(claims, issuer, configuredIssuer) {
      const id = standardIdentity(claims, issuer);
      const tid = str(claims.tid)?.toLowerCase();
      // A specific tenant's discovery document names that tenant's issuer; "organizations"/"common" name a template.
      const singleTenant = !configuredIssuer.includes('{tenantid}');
      if (allowed.length && (!tid || !allowed.includes(tid))) throw new SsoError('tenant_not_allowed', 'Your Microsoft organisation is not allowed to sign in here');
      // Entra does not verify the email claim: any tenant admin can set any address. Trust it only from
      // tenants the deployment chose (single tenant, or allowedTenants), or when Entra marks the domain
      // verified (optional claim xms_edov). Otherwise the email cannot link accounts or pass domain rules.
      const email = id.email ?? (str(claims.preferred_username)?.includes('@') ? str(claims.preferred_username)!.toLowerCase() : undefined);
      const trusted = claims.xms_edov === true || claims.xms_edov === 'true' || (tid !== MICROSOFT_CONSUMER_TENANT && (singleTenant || (!!tid && allowed.includes(tid))));
      // Entra's sub is per application; oid+tid is the stable user id across apps. Keep sub: it is what OIDC promises.
      return { ...id, email, emailVerified: !!email && trusted, organization: tid };
    },
  });
}
