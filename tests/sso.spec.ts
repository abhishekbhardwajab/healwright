/**
 * Single sign-on (OIDC): Google and Microsoft presets against a fake identity
 * provider, who may sign in (domains, admins, invited people, verified email),
 * ID token checks, login-CSRF state binding, the Chrome extension sign-in, and
 * SSO next to local passwords.
 */
import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { googleConnector, microsoftConnector } from '../src/team/sso/oidc.js';
import { ssoFromEnv } from '../src/team/sso/config.js';
import { safeReturnTo } from '../src/team/sso/service.js';
import { extensionRedirectOk } from '../src/server/sso.js';
import { startFakeIdp, type FakeIdp, type IdpUser } from './fake-idp.js';
import { TMP, type Server } from './helpers.js';

const EXT_ID = 'aeipdefgppjhmblaoaedkpnfofnbjene';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const EXT_REDIRECT = `https://${EXT_ID}.chromiumapp.org/sso`;
const T1 = '11111111-1111-1111-1111-111111111111';
const T2 = '22222222-2222-2222-2222-222222222222';

const servers: Server[] = [];
const idps: FakeIdp[] = [];
test.afterAll(async () => {
  for (const s of servers) await s.close();
  for (const i of idps) await i.close();
});

async function idp(kind: 'google' | 'microsoft' = 'google') { const i = await startFakeIdp(kind); idps.push(i); return i; }

async function boot(name: string, cfg: Partial<ServerConfig>) {
  const dataDir = path.join(TMP, 'sso-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  return { server, base: `http://localhost:${server.port}` };
}

const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(name + '='))?.split(';')[0];

/** Runs a whole web sign-in the way a browser would (following redirects by hand to see each hop). */
async function signIn(base: string, provider: string, o: { query?: string; dropStateCookie?: boolean } = {}) {
  const start = await fetch(`${base}/api/auth/sso/${provider}/start${o.query ?? ''}`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  const stateCookie = cookieOf(start, 'hw_sso_state');
  const atIdp = start.headers.get('location')!;
  if (!atIdp.includes('/authorize')) return { location: atIdp, session: undefined, callback: undefined, stateCookie };
  const back = await fetch(atIdp, { redirect: 'manual' });
  const callback = back.headers.get('location')!;
  const done = await fetch(callback, { redirect: 'manual', headers: stateCookie && !o.dropStateCookie ? { cookie: stateCookie } : {} });
  expect(done.status).toBe(302);
  const session = cookieOf(done, 'hw_session');
  return { location: done.headers.get('location')!, session: session && session !== 'hw_session=' ? session : undefined, callback, stateCookie };
}

const api = async (base: string, method: string, url: string, auth: { cookie?: string; bearer?: string; origin?: string } = {}, body?: unknown) => {
  const res = await fetch(base + url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}), ...(auth.origin ? { origin: auth.origin } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => undefined) as any };
};

const google = (i: FakeIdp, hostedDomains?: string[]) => googleConnector({ clientId: i.clientId, clientSecret: i.clientSecret, issuer: i.base, hostedDomains });
const ana: IdpUser = { sub: 'g-ana', email: 'ana@example.com', email_verified: true, name: 'Ana Example' };

test('Google sign-in: allowed domain gets an account and a session; the audit trail records it', async () => {
  const g = await idp();
  const { base, server } = await boot('google', { auth: 'sso', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'], admins: ['boss@example.com'] } } });

  const me0 = await api(base, 'GET', '/api/auth/me');
  expect(me0.json).toMatchObject({ mode: 'sso', user: null, passwords: false, needsSetup: false, sso: [{ id: 'google', label: 'Google', kind: 'oidc' }] });

  // The admin arrives first (AUTH_ADMINS), then a colleague from the allowed domain.
  g.nextUser = { sub: 'g-boss', email: 'boss@example.com', email_verified: true, name: 'The Boss' };
  const boss = await signIn(base, 'google');
  expect(boss.location).toBe('/');
  expect(boss.session).toBeTruthy();
  const bossMe = await api(base, 'GET', '/api/auth/me', { cookie: boss.session });
  expect(bossMe.json.user).toMatchObject({ name: 'The Boss', email: 'boss@example.com', admin: true });

  // The authorize request used PKCE S256, a nonce and the registered redirect URI.
  const q = g.lastAuthorize!;
  expect(q.get('code_challenge_method')).toBe('S256');
  expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(q.get('nonce')).toBeTruthy();
  expect(q.get('scope')).toBe('openid email profile');
  expect(q.get('redirect_uri')).toBe(`${base}/api/auth/sso/google/callback`);

  g.nextUser = ana;
  const first = await signIn(base, 'google');
  const me = await api(base, 'GET', '/api/auth/me', { cookie: first.session });
  expect(me.json.user).toMatchObject({ name: 'Ana Example', email: 'ana@example.com', admin: false });
  expect(me.json.workspaces).toEqual([]); // no access until an owner adds her

  // Signing in again finds the same account by its identity.
  const again = await signIn(base, 'google');
  expect((await api(base, 'GET', '/api/auth/me', { cookie: again.session })).json.user.id).toBe(me.json.user.id);
  expect(server.store.listUsers().filter((u) => u.email === 'ana@example.com')).toHaveLength(1);
  expect(server.store.findUserByEmail('ana@example.com')!.identities).toEqual([`oidc:${g.base}|g-ana`]);

  // An SSO user can be given a workspace role and then reads it; and can create API tokens for CI.
  expect((await api(base, 'POST', '/api/workspaces/default/members', { cookie: boss.session }, { email: 'ana@example.com', role: 'editor' })).status).toBe(200);
  expect((await api(base, 'GET', '/api/auth/me', { cookie: first.session })).json.workspaces).toMatchObject([{ id: 'default', role: 'editor' }]);
  const tok = await api(base, 'POST', '/api/auth/tokens', { cookie: first.session }, { name: 'CI' });
  expect(tok.json.token).toMatch(/^hwt_/);
  expect((await api(base, 'GET', '/api/tests', { bearer: tok.json.token })).status).toBe(200);

  // Sign out ends the session.
  expect((await api(base, 'POST', '/api/auth/logout', { cookie: first.session })).status).toBe(200);
  expect((await api(base, 'GET', '/api/auth/me', { cookie: first.session })).json.user).toBeNull();

  const log = (await api(base, 'GET', '/api/activity', { cookie: boss.session })).json as Array<{ action: string; details?: Record<string, unknown> }>;
  expect(log.some((e) => e.action === 'user.created' && e.details?.via === 'sso' && e.details?.email === 'ana@example.com')).toBe(true);
  expect(log.filter((e) => e.action === 'auth.login' && e.details?.provider === 'google').length).toBeGreaterThanOrEqual(3);

  // The People list marks SSO accounts.
  const people = (await api(base, 'GET', '/api/users', { cookie: boss.session })).json as Array<{ email: string; sso: boolean; hasPassword: boolean }>;
  expect(people.find((p) => p.email === 'ana@example.com')).toMatchObject({ sso: true, hasPassword: false });
});

test('who may sign in: not invited, unverified email, invited by email (linked), disabled, cancelled', async () => {
  const g = await idp();
  const { base, server } = await boot('policy', { auth: 'sso', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'], admins: ['boss@example.com'] } } });
  g.nextUser = { sub: 'g-boss', email: 'boss@example.com', email_verified: true };
  const boss = (await signIn(base, 'google')).session;

  // Another domain, not added by an admin: refused, no session, and the failure is audited.
  g.nextUser = { sub: 'g-eve', email: 'eve@elsewhere.test', email_verified: true };
  const eve = await signIn(base, 'google');
  expect(eve.location).toBe('/?sso_error=not_invited');
  expect(eve.session).toBeUndefined();
  expect(server.store.findUserByEmail('eve@elsewhere.test')).toBeUndefined();

  // An allowed domain but an email the provider did not verify: refused.
  g.nextUser = { sub: 'g-unv', email: 'sneaky@example.com', email_verified: false };
  expect((await signIn(base, 'google')).location).toBe('/?sso_error=email_not_verified');

  // An admin adds a contractor from another domain by email; their SSO identity links to that account.
  const added = await api(base, 'POST', '/api/users', { cookie: boss }, { name: 'Carl Contractor', email: 'carl@agency.test' });
  expect(added.status).toBe(200);
  expect(added.json.invitePath).toBeUndefined(); // no invite link with SSO: they just sign in
  g.nextUser = { sub: 'g-carl', email: 'carl@agency.test', email_verified: true, name: 'Carl C.' };
  const carl = await signIn(base, 'google');
  expect((await api(base, 'GET', '/api/auth/me', { cookie: carl.session })).json.user).toMatchObject({ id: added.json.user.id, name: 'Carl Contractor' });

  // ...but an unverified email never links to an existing account.
  g.nextUser = { sub: 'g-impostor', email: 'carl@agency.test', email_verified: false };
  expect((await signIn(base, 'google')).location).toBe('/?sso_error=email_not_verified');
  expect(server.store.getUser(added.json.user.id)!.identities).toEqual([`oidc:${g.base}|g-carl`]);

  // Disabled people cannot sign in.
  expect((await api(base, 'PATCH', `/api/users/${added.json.user.id}`, { cookie: boss }, { disabled: true })).status).toBe(200);
  g.nextUser = { sub: 'g-carl', email: 'carl@agency.test', email_verified: true };
  expect((await signIn(base, 'google')).location).toBe('/?sso_error=account_disabled');
  expect((await api(base, 'GET', '/api/auth/me', { cookie: carl.session })).json.user).toBeNull(); // existing session revoked too

  // Cancelling at the provider.
  g.nextUser = null;
  expect((await signIn(base, 'google')).location).toBe('/?sso_error=access_denied');

  const log = (await api(base, 'GET', '/api/activity?workspaceId=tenant', { cookie: boss })).json as Array<{ action: string; details?: Record<string, unknown> }>;
  const reasons = log.filter((e) => e.action === 'auth.login_failed').map((e) => e.details?.reason);
  expect(reasons).toEqual(expect.arrayContaining(['not_invited', 'email_not_verified', 'account_disabled', 'access_denied']));
  expect(log.some((e) => e.action === 'auth.identity_linked')).toBe(true);
});

test('Google Workspace domain restriction (hd)', async () => {
  const g = await idp();
  const { base } = await boot('hd', { auth: 'sso', sso: { connectors: [google(g, ['example.com'])], policy: { allowedDomains: ['example.com', 'gmail.com'] } } });
  g.nextUser = { sub: 'g-p', email: 'pat@gmail.com', email_verified: true };
  expect((await signIn(base, 'google')).location).toBe('/?sso_error=domain_not_allowed');
  expect(g.lastAuthorize!.get('hd')).toBe('example.com');
  g.nextUser = { ...ana, hd: 'example.com' };
  const ok = await signIn(base, 'google');
  expect(ok.session).toBeTruthy();
});

test('ID tokens are verified: signature, algorithm, issuer, audience, expiry and nonce', async () => {
  const g = await idp();
  const { base, server } = await boot('tokens', { auth: 'sso', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'] } } });
  const cases: Array<[string, FakeIdp['tamper']]> = [
    ['signed with another key', () => ({ sign: 'other-key' })],
    ['alg none', () => ({ sign: 'none' })],
    ['wrong issuer', (c) => { c.iss = 'https://evil.example'; }],
    ['another audience', (c) => { c.aud = 'someone-else'; }],
    ['several audiences without azp', (c) => { c.aud = [g.clientId, 'other']; }],
    ['expired', (c) => { c.exp = Math.floor(Date.now() / 1000) - 3600; }],
    ['wrong nonce', (c) => { c.nonce = 'replayed'; }],
    ['unknown key id', (_c, h) => { h.kid = 'nope'; }],
  ];
  for (const [what, tamper] of cases) {
    g.nextUser = ana;
    g.tamper = tamper;
    const r = await signIn(base, 'google');
    expect(r.location, what).toBe('/?sso_error=invalid_token');
    expect(r.session, what).toBeUndefined();
  }
  expect(server.store.findUserByEmail('ana@example.com')).toBeUndefined();
  // And the untampered token works.
  g.nextUser = ana;
  expect((await signIn(base, 'google')).session).toBeTruthy();
});

test('login CSRF: the callback needs the state cookie of the browser that started, and works once', async () => {
  const g = await idp();
  const { base } = await boot('state', { auth: 'sso', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'] } } });
  g.nextUser = ana;
  // An attacker's callback URL opened in a victim's browser (no state cookie) does not sign the victim in.
  const r = await signIn(base, 'google', { dropStateCookie: true });
  expect(r.location).toBe('/?sso_error=state_mismatch');
  expect(r.session).toBeUndefined();
  // The state is single-use: replaying a finished callback fails.
  const ok = await signIn(base, 'google');
  expect(ok.session).toBeTruthy();
  const replay = await fetch(ok.callback!, { redirect: 'manual', headers: { cookie: ok.stateCookie! } });
  expect(replay.headers.get('location')).toBe('/?sso_error=expired');
  // State cookie is HttpOnly, Lax and scoped to the SSO routes.
  const start = await fetch(`${base}/api/auth/sso/google/start`, { redirect: 'manual' });
  expect(start.headers.getSetCookie().find((c) => c.startsWith('hw_sso_state='))).toMatch(/Path=\/api\/auth\/sso; HttpOnly; SameSite=Lax/);
  // Unknown provider.
  const unknown = await fetch(`${base}/api/auth/sso/nope/start`, { redirect: 'manual' });
  expect(unknown.headers.get('location')).toBe('/?sso_error=unknown_provider');
});

test('return path after sign-in stays on the studio', async () => {
  const g = await idp();
  const { base } = await boot('return', { auth: 'sso', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'] } } });
  g.nextUser = ana;
  expect((await signIn(base, 'google', { query: `?return=${encodeURIComponent('/?workspace=ws1&test=t2')}` })).location).toBe('/?workspace=ws1&test=t2');
  expect((await signIn(base, 'google', { query: `?return=${encodeURIComponent('//evil.example/x')}` })).location).toBe('/');
  for (const bad of ['https://evil.example', '//evil', '/\\evil', 'javascript:alert(1)', '/ space']) expect(safeReturnTo(bad), bad).toBe('/');
  expect(safeReturnTo('/a/b?c=d')).toBe('/a/b?c=d');
});

test('Microsoft: single tenant, multi-tenant with allowed tenants, and untrusted email from other tenants', async () => {
  const m = await idp('microsoft');
  const ms = (o: Partial<Parameters<typeof microsoftConnector>[0]>) => microsoftConnector({ clientId: m.clientId, clientSecret: m.clientSecret, authority: m.base, ...o });

  // Single tenant (a tenant id): its issuer is fixed, emails from it are trusted.
  const single = await boot('ms-single', { auth: 'sso', sso: { connectors: [ms({ tenant: T1 })], policy: { allowedDomains: ['contoso.test'] } } });
  m.nextUser = { sub: 'm-ana', tid: T1, email: 'ana@contoso.test', name: 'Ana Contoso' };
  const r1 = await signIn(single.base, 'microsoft');
  expect(r1.session).toBeTruthy();
  expect(single.server.store.findUserByEmail('ana@contoso.test')!.identities).toEqual([`oidc:${m.base}/${T1}/v2.0|m-ana`]);
  // A token from another tenant does not match the single-tenant issuer.
  m.nextUser = { sub: 'm-x', tid: T2, email: 'x@contoso.test' };
  expect((await signIn(single.base, 'microsoft')).location).toBe('/?sso_error=invalid_token');

  // Multi-tenant ("organizations") with an allow-list.
  const multi = await boot('ms-multi', { auth: 'sso', sso: { connectors: [ms({ tenant: 'organizations', allowedTenants: [T1] })], policy: { allowedDomains: ['contoso.test'] } } });
  m.nextUser = { sub: 'm-ana', tid: T1, email: 'ana@contoso.test' };
  expect((await signIn(multi.base, 'microsoft')).session).toBeTruthy();
  m.nextUser = { sub: 'm-mal', tid: T2, email: 'mallory@contoso.test' };
  expect((await signIn(multi.base, 'microsoft')).location).toBe('/?sso_error=tenant_not_allowed');

  // Multi-tenant without an allow-list: any tenant can sign in, but its email claim is not trusted
  // (a tenant admin can set any address), so it can neither pass the domain rule nor take over an account.
  const open = await boot('ms-open', { auth: 'sso', sso: { connectors: [ms({ tenant: 'organizations' })], policy: { allowedDomains: ['contoso.test'] } } });
  m.nextUser = { sub: 'm-mal', tid: T2, email: 'ana@contoso.test' };
  expect((await signIn(open.base, 'microsoft')).location).toBe('/?sso_error=email_not_verified');
  // ...unless Entra marks the email domain as verified (optional claim xms_edov).
  m.nextUser = { sub: 'm-ana2', tid: T2, email: 'ana@contoso.test', xms_edov: true };
  expect((await signIn(open.base, 'microsoft')).session).toBeTruthy();
  // The discovery document used the tenant path and the token's tid filled the issuer template.
  expect(m.lastAuthorize!.get('client_id')).toBe(m.clientId);
});

test('Chrome extension signs in with SSO: one-time code bound by PKCE, then an expiring API token', async () => {
  const g = await idp();
  const { base, server } = await boot('ext', { auth: 'sso', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'], admins: ['ana@example.com'] } } });
  g.nextUser = ana;
  const verifier = 'v'.repeat(20) + Math.random().toString(36).slice(2) + 'x'.repeat(20);
  const { createHash } = await import('node:crypto');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const qs = (o: Record<string, string>) => '?' + new URLSearchParams(o).toString();
  const startQ = { client: 'extension', redirect_uri: EXT_REDIRECT, state: 'ext-state-1', code_challenge: challenge, code_challenge_method: 'S256' };

  // An extension the server does not allow cannot use the flow.
  const other = await fetch(`${base}/api/auth/sso/google/start${qs({ ...startQ, redirect_uri: 'https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.chromiumapp.org/sso' })}`, { redirect: 'manual' });
  expect(other.status).toBe(400);
  expect((await fetch(`${base}/api/auth/sso/google/start${qs({ ...startQ, code_challenge_method: 'plain' })}`, { redirect: 'manual' })).status).toBe(400);

  // launchWebAuthFlow: start -> provider -> callback -> back to the extension's chromiumapp.org URL. No cookies involved.
  const start = await fetch(`${base}/api/auth/sso/google/start${qs(startQ)}`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  expect(cookieOf(start, 'hw_sso_state')).toBeUndefined();
  const back = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const done = await fetch(back.headers.get('location')!, { redirect: 'manual' });
  expect(cookieOf(done, 'hw_session')).toBeUndefined(); // no browser session for the extension flow
  const to = new URL(done.headers.get('location')!);
  expect(`${to.origin}${to.pathname}`).toBe(EXT_REDIRECT);
  expect(to.searchParams.get('state')).toBe('ext-state-1');
  const code = to.searchParams.get('code')!;
  expect(code).toBeTruthy();

  // The wrong verifier is refused: a stolen code is useless without the verifier the extension kept.
  const ext = { origin: EXT_ORIGIN };
  const wrong = await api(base, 'POST', '/api/auth/sso/token', ext, { code, code_verifier: 'nope', redirect_uri: EXT_REDIRECT });
  expect(wrong.status).toBe(400);
  // The code was single-use, so even the right verifier fails now: start again.
  expect((await api(base, 'POST', '/api/auth/sso/token', ext, { code, code_verifier: verifier, redirect_uri: EXT_REDIRECT })).status).toBe(400);

  const run = async () => {
    const s = await fetch(`${base}/api/auth/sso/google/start${qs(startQ)}`, { redirect: 'manual' });
    const b = await fetch(s.headers.get('location')!, { redirect: 'manual' });
    const d = await fetch(b.headers.get('location')!, { redirect: 'manual' });
    return new URL(d.headers.get('location')!).searchParams.get('code')!;
  };
  const tok = await api(base, 'POST', '/api/auth/sso/token', ext, { code: await run(), code_verifier: verifier, redirect_uri: EXT_REDIRECT });
  expect(tok.status).toBe(200);
  expect(tok.json.token).toMatch(/^hwt_/);
  expect(tok.json.user).toMatchObject({ name: 'Ana Example', email: 'ana@example.com' });
  expect(tok.json.expiresAt - Date.now()).toBeGreaterThan(29 * 24 * 3600_000);
  const cfg = await api(base, 'GET', '/api/recorder/config', { bearer: tok.json.token, origin: EXT_ORIGIN });
  expect(cfg.status).toBe(200);
  expect(cfg.json.user.name).toBe('Ana Example');
  const saved = server.store.listTokens(cfg.json.user.id).find((t) => t.id === tok.json.tokenId)!;
  expect(saved).toMatchObject({ kind: 'api', name: 'Chrome extension (Google)' });

  // Sign out from the extension revokes its own token.
  expect((await api(base, 'DELETE', `/api/auth/tokens/${tok.json.tokenId}`, { bearer: tok.json.token, origin: EXT_ORIGIN })).status).toBe(200);
  expect((await api(base, 'GET', '/api/recorder/config', { bearer: tok.json.token, origin: EXT_ORIGIN })).status).toBe(401);

  // A web page cannot redeem codes (cross-origin POST is blocked before any SSO logic).
  expect((await api(base, 'POST', '/api/auth/sso/token', { origin: 'https://evil.example' }, { code: 'x', code_verifier: verifier, redirect_uri: EXT_REDIRECT })).status).toBe(403);

  // Refused sign-ins go back to the extension with an error, not to the studio.
  g.nextUser = { sub: 'g-eve', email: 'eve@elsewhere.test', email_verified: true };
  const s2 = await fetch(`${base}/api/auth/sso/google/start${qs(startQ)}`, { redirect: 'manual' });
  const b2 = await fetch(s2.headers.get('location')!, { redirect: 'manual' });
  const d2 = await fetch(b2.headers.get('location')!, { redirect: 'manual' });
  const to2 = new URL(d2.headers.get('location')!);
  expect(`${to2.origin}${to2.pathname}`).toBe(EXT_REDIRECT);
  expect(to2.searchParams.get('error')).toBe('not_invited');
  expect(to2.searchParams.get('code')).toBeNull();
});

test('SSO next to passwords (AUTH_MODE=local), and SSO routes are off in other modes', async () => {
  const g = await idp();
  const { base } = await boot('mixed', { auth: 'local', sso: { connectors: [google(g)], policy: { allowedDomains: ['example.com'] } } });
  expect((await api(base, 'GET', '/api/auth/me')).json).toMatchObject({ mode: 'local', passwords: true, needsSetup: true, sso: [{ id: 'google' }] });
  const setup = await fetch(`${base}/api/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' }) });
  expect(setup.status).toBe(200);
  // Ada's Google account (same verified email) links to her password account.
  g.nextUser = { sub: 'g-ada', email: 'ada@example.com', email_verified: true };
  const r = await signIn(base, 'google');
  expect((await api(base, 'GET', '/api/auth/me', { cookie: r.session })).json.user).toMatchObject({ email: 'ada@example.com', admin: true });

  const none = await boot('none-mode', { auth: 'none', sso: { connectors: [google(g)] } });
  expect((await api(none.base, 'GET', '/api/auth/me')).json.sso).toEqual([]);
  const proxy = await boot('proxy-mode', { auth: 'proxy', sso: { connectors: [google(g)] } });
  expect((await fetch(`${proxy.base}/api/auth/sso/google/start`, { redirect: 'manual' })).status).toBe(401);

  await expect(startServer({ port: 0, dataDir: path.join(TMP, 'sso-empty'), ai: null, auth: 'sso' })).rejects.toThrow(/SSO connector/);
});

test('configuration from environment variables', () => {
  const o = ssoFromEnv({
    SSO_GOOGLE_CLIENT_ID: 'g', SSO_GOOGLE_CLIENT_SECRET: 'gs', SSO_GOOGLE_DOMAINS: 'example.com',
    SSO_MICROSOFT_CLIENT_ID: 'm', SSO_MICROSOFT_CLIENT_SECRET: 'ms', SSO_MICROSOFT_TENANT: T1,
    SSO_OIDC_ISSUER: 'https://example.okta.com', SSO_OIDC_CLIENT_ID: 'o', SSO_OIDC_LABEL: 'Okta',
    SSO_ALLOWED_DOMAINS: 'example.com, example.org', AUTH_ADMINS: 'boss@example.com', PUBLIC_URL: 'https://hw.example.com/',
  });
  expect(o.connectors.map((c) => [c.id, c.label])).toEqual([['google', 'Google'], ['microsoft', 'Microsoft'], ['oidc', 'Okta']]);
  expect(o.policy).toEqual({ allowedDomains: ['example.com', 'example.org'], admins: ['boss@example.com'] });
  expect(o.publicUrl).toBe('https://hw.example.com');
  expect(() => ssoFromEnv({ SSO_GOOGLE_CLIENT_ID: 'g' })).toThrow(/SSO_GOOGLE_CLIENT_SECRET/);
  expect(ssoFromEnv({}).connectors).toEqual([]);

  const allowed = new Set([EXT_ORIGIN]);
  expect(extensionRedirectOk(EXT_REDIRECT, allowed)).toBe(true);
  expect(extensionRedirectOk(`https://${EXT_ID}.chromiumapp.org/`, allowed)).toBe(true);
  for (const bad of [`http://${EXT_ID}.chromiumapp.org/`, `https://${EXT_ID}.chromiumapp.org.evil.test/`, `https://x.${EXT_ID}.chromiumapp.org/`, `https://${EXT_ID}.chromiumapp.org:444/`, 'https://evil.test/', 'not a url']) {
    expect(extensionRedirectOk(bad, allowed), bad).toBe(false);
  }
});
