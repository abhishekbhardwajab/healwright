import type express from 'express';
import type { Access } from '../team/access.js';
import { issueToken, readCookie, type AuthProvider } from '../team/auth.js';
import { EXTENSION_TOKEN_TTL_MS, type ExtensionClient, type SsoService } from '../team/sso/service.js';
import { SsoError } from '../team/sso/types.js';
import { HttpError } from '../team/access.js';
import { setSessionCookie } from './team.js';

/**
 * Single sign-on routes (all public; they are how people get a session):
 *
 *   GET  /api/auth/sso/:id/start      send the browser to the identity provider
 *   GET  /api/auth/sso/:id/callback   the provider sends it back here
 *   POST /api/auth/sso/token          the Chrome extension trades a one-time code for an API token
 *
 * Web sign-ins end with the usual session cookie. The extension starts the same
 * flow through chrome.identity.launchWebAuthFlow with client=extension; it gets
 * a one-time code at https://<its id>.chromiumapp.org/, bound to it by PKCE.
 */
export const SSO_STATE_COOKIE = 'hw_sso_state';

export interface SsoRouteDeps {
  sso: SsoService;
  auth: AuthProvider;
  access: Access;
  /** chrome-extension://<id> origins allowed to call the API; only their chromiumapp.org redirects are accepted. */
  extensionOrigins: Set<string>;
}

const isHttps = (req: express.Request) => req.secure || req.headers['x-forwarded-proto'] === 'https';
const baseUrl = (req: express.Request) => `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;

/** The extension's redirect URL, accepted only for an extension the server allows. */
export function extensionRedirectOk(uri: string, allowed: Set<string>): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  const m = /^([a-p]{32})\.chromiumapp\.org$/.exec(u.hostname);
  return u.protocol === 'https:' && !!m && !u.port && !u.username && !u.password && !u.hash && allowed.has(`chrome-extension://${m[1]}`);
}

export function mountSsoRoutes(app: express.Express, d: SsoRouteDeps) {
  const { sso, access } = d;
  const query = (req: express.Request) => {
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.query)) out[k] = typeof v === 'string' ? v : undefined;
    return out;
  };
  const backToStudio = (res: express.Response, path: string, error?: SsoError) =>
    res.redirect(302, error ? `/?sso_error=${encodeURIComponent(error.code)}` : path);
  const backToExtension = (res: express.Response, ext: ExtensionClient, q: Record<string, string>) => {
    const u = new URL(ext.redirectUri);
    for (const [k, v] of Object.entries({ ...q, state: ext.state })) u.searchParams.set(k, v);
    res.redirect(302, u.toString());
  };

  app.get('/api/auth/sso/:id/start', async (req, res) => {
    const q = query(req);
    try {
      let ext: ExtensionClient | undefined;
      if (q.client === 'extension') {
        if (!q.redirect_uri || !extensionRedirectOk(q.redirect_uri, d.extensionOrigins)) throw new HttpError(400, 'This extension is not allowed to sign in here (EXTENSION_ORIGINS)');
        if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? '')) throw new HttpError(400, 'code_challenge (S256) is required');
        if (!q.state || q.state.length > 200) throw new HttpError(400, 'state is required');
        ext = { redirectUri: q.redirect_uri, state: q.state, codeChallenge: q.code_challenge! };
      }
      const r = await sso.begin(req.params.id, baseUrl(req), { returnTo: q.return, ext });
      if (!ext) {
        // Lax, not Strict: it must come back on the provider's top-level redirect to the callback.
        res.setHeader('Set-Cookie', `${SSO_STATE_COOKIE}=${r.state}; Path=/api/auth/sso; HttpOnly; SameSite=Lax; Max-Age=600${isHttps(req) ? '; Secure' : ''}`);
      }
      res.redirect(302, r.url);
    } catch (e) {
      if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
      if (e instanceof SsoError) return q.client === 'extension' ? res.status(400).json({ error: e.message, code: e.code }) : backToStudio(res, '/', e);
      res.status(500).json({ error: 'Could not start sign-in' });
    }
  });

  app.get('/api/auth/sso/:id/callback', async (req, res) => {
    const id = req.params.id;
    const params = query(req);
    res.append('Set-Cookie', `${SSO_STATE_COOKIE}=; Path=/api/auth/sso; HttpOnly; SameSite=Lax; Max-Age=0`);
    let ext: ExtensionClient | undefined;
    try {
      const pending = await sso.resume(id, params, readCookie(req, SSO_STATE_COOKIE));
      ext = pending.ext && extensionRedirectOk(pending.ext.redirectUri, d.extensionOrigins) ? pending.ext : undefined;
      if (pending.ext && !ext) throw new SsoError('extension_not_allowed', 'This extension is no longer allowed');
      const r = { ...(await sso.finish(pending, baseUrl(req), params)), returnTo: pending.returnTo, ext };
      const details = { via: 'sso', provider: id, ...(r.created ? { created: true } : {}), ...(r.linked ? { linked: true } : {}), ...(r.ext ? { client: 'extension' } : {}) };
      if (r.created) access.log({ user: r.user }, { workspaceId: null, action: 'user.created', targetType: 'user', targetId: r.user.id, details: { email: r.user.email ?? null, admin: !!r.user.admin, via: 'sso', provider: id } });
      if (r.linked) access.log({ user: r.user }, { workspaceId: null, action: 'auth.identity_linked', targetType: 'user', targetId: r.user.id, details: { provider: id } });
      if (r.ext) {
        const code = await sso.issueExtensionCode(r.user.id, id, r.ext);
        access.log({ user: r.user }, { workspaceId: null, action: 'auth.login', targetType: 'user', targetId: r.user.id, details });
        return backToExtension(res, r.ext, { code });
      }
      const { secret } = issueToken(sso.store, r.user.id, 'session');
      res.append('Set-Cookie', setSessionCookie(req, secret));
      access.log({ user: r.user }, { workspaceId: null, action: 'auth.login', targetType: 'user', targetId: r.user.id, details });
      backToStudio(res, r.returnTo);
    } catch (e) {
      const err = e instanceof SsoError ? e : new SsoError('failed', 'Sign-in failed');
      if (!(e instanceof SsoError)) console.error('SSO callback failed:', e);
      access.log({ user: { id: 'anonymous' } }, { workspaceId: null, action: 'auth.login_failed', targetType: 'user', details: { via: 'sso', provider: id.slice(0, 32), reason: err.code, ...(ext ? { client: 'extension' } : {}) } });
      if (ext) return backToExtension(res, ext, { error: err.code, error_description: err.message });
      backToStudio(res, '/', err);
    }
  });

  app.post('/api/auth/sso/token', async (req, res) => {
    const b = (req.body ?? {}) as { code?: string; code_verifier?: string; redirect_uri?: string; name?: string };
    try {
      const redirectUri = String(b.redirect_uri ?? '');
      if (!extensionRedirectOk(redirectUri, d.extensionOrigins)) throw new SsoError('extension_not_allowed', 'This extension is not allowed to sign in here (EXTENSION_ORIGINS)');
      const { user, connectorId } = await sso.redeemExtensionCode(String(b.code ?? ''), String(b.code_verifier ?? ''), redirectUri);
      const name = `Chrome extension (${sso.connector(connectorId).label})`;
      const t = issueToken(sso.store, user.id, 'api', name, EXTENSION_TOKEN_TTL_MS);
      access.log({ user }, { workspaceId: null, action: 'token.created', targetType: 'token', targetId: t.id, details: { name, via: 'sso' } });
      res.json({ token: t.secret, tokenId: t.id, expiresAt: t.expiresAt, user: { id: user.id, name: user.name, email: user.email } });
    } catch (e) {
      const err = e instanceof SsoError ? e : new SsoError('failed', 'Sign-in failed');
      res.status(400).json({ error: err.message, code: err.code });
    }
  });
}
