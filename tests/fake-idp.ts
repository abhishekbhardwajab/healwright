/**
 * A small OpenID Connect provider for tests: discovery, authorize (signs in
 * whoever `nextUser` says, no page), token (checks the code, client, redirect
 * URI and PKCE verifier) and JWKS. It can pose as Google (fixed issuer) or as
 * Microsoft Entra (issuer per tenant, "{tenantid}" template for multi-tenant).
 */
import express from 'express';
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

export interface IdpUser { sub: string; email?: string; email_verified?: boolean; name?: string; [claim: string]: unknown }

export interface FakeIdp {
  base: string;
  clientId: string;
  clientSecret: string;
  /** Who the next /authorize signs in. null: the person cancels (error=access_denied). */
  nextUser: IdpUser | null;
  /** Changes the next ID token's claims or header (to test rejection). */
  tamper?: (claims: Record<string, unknown>, header: Record<string, unknown>) => { sign?: 'other-key' | 'none' } | void;
  /** Last authorize request's query. */
  lastAuthorize?: URLSearchParams;
  tokenCalls: number;
  close(): Promise<void>;
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function signRs256(header: object, claims: object, key: KeyObject) {
  const input = `${b64(header)}.${b64(claims)}`;
  const s = createSign('RSA-SHA256').update(input).sign(key).toString('base64url');
  return `${input}.${s}`;
}

/**
 * kind "google": issuer = base. kind "microsoft": routes under /:tenant/v2.0; a
 * GUID tenant has that issuer, other tenants ("organizations") the {tenantid} template.
 */
export async function startFakeIdp(kind: 'google' | 'microsoft' = 'google'): Promise<FakeIdp> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const kid = 'k1';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };
  const codes = new Map<string, { user: IdpUser; nonce: string; challenge: string; redirectUri: string; clientId: string; tenant?: string }>();
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const idp: FakeIdp = { base: '', clientId: 'client-' + kind, clientSecret: 'secret-' + kind, nextUser: null, tokenCalls: 0, close: async () => {} };

  const isGuid = (t: string) => /^[0-9a-f-]{36}$/i.test(t);
  const issuerFor = (tenant?: string) => kind === 'google' ? idp.base : `${idp.base}/${tenant && isGuid(tenant) ? tenant : '{tenantid}'}/v2.0`;
  const prefix = kind === 'google' ? '' : '/:tenant/v2.0';

  app.get(`${prefix}/.well-known/openid-configuration`, (req, res) => {
    const t = (req.params as { tenant?: string }).tenant;
    const root = kind === 'google' ? idp.base : `${idp.base}/${t}/v2.0`;
    res.json({ issuer: issuerFor(t), authorization_endpoint: `${root}/authorize`, token_endpoint: `${root}/token`, jwks_uri: `${idp.base}/jwks` });
  });
  app.get('/jwks', (_req, res) => res.json({ keys: [jwk] }));
  app.get(`${prefix}/authorize`, (req, res) => {
    const q = new URLSearchParams(req.query as Record<string, string>);
    idp.lastAuthorize = q;
    const redirect = new URL(q.get('redirect_uri')!);
    redirect.searchParams.set('state', q.get('state') ?? '');
    if (!idp.nextUser) { redirect.searchParams.set('error', 'access_denied'); return res.redirect(302, redirect.toString()); }
    const code = randomBytes(16).toString('hex');
    codes.set(code, { user: idp.nextUser, nonce: q.get('nonce') ?? '', challenge: q.get('code_challenge') ?? '', redirectUri: q.get('redirect_uri')!, clientId: q.get('client_id')!, tenant: (req.params as { tenant?: string }).tenant });
    redirect.searchParams.set('code', code);
    res.redirect(302, redirect.toString());
  });
  app.post(`${prefix}/token`, (req, res) => {
    idp.tokenCalls++;
    const b = req.body as Record<string, string>;
    const c = codes.get(b.code);
    codes.delete(b.code);
    if (!c) return res.status(400).json({ error: 'invalid_grant' });
    if (b.client_id !== idp.clientId || b.client_secret !== idp.clientSecret) return res.status(401).json({ error: 'invalid_client' });
    if (b.redirect_uri !== c.redirectUri) return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri' });
    if (createHash('sha256').update(b.code_verifier ?? '').digest('base64url') !== c.challenge) return res.status(400).json({ error: 'invalid_grant', error_description: 'pkce' });
    const now = Math.floor(Date.now() / 1000);
    const tid = typeof c.user.tid === 'string' ? c.user.tid : undefined;
    const iss = kind === 'google' ? idp.base : `${idp.base}/${tid ?? c.tenant}/v2.0`;
    const claims: Record<string, unknown> = { iss, aud: idp.clientId, iat: now, exp: now + 600, nonce: c.nonce, ...c.user };
    const header: Record<string, unknown> = { alg: 'RS256', kid, typ: 'JWT' };
    const how = idp.tamper?.(claims, header) ?? {};
    idp.tamper = undefined;
    const idToken = how.sign === 'none' ? `${b64({ ...header, alg: 'none' })}.${b64(claims)}.` : signRs256(header, claims, how.sign === 'other-key' ? other : privateKey);
    res.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken, expires_in: 600 });
  });

  const server: Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  idp.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  idp.close = () => new Promise((r) => server.close(() => r()));
  return idp;
}
