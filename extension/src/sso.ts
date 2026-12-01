/// <reference types="chrome" />
/**
 * Single sign-on for the extension. The studio runs the sign-in with the
 * identity provider (Google, Microsoft, OIDC); the extension opens it with
 * chrome.identity.launchWebAuthFlow and gets back a one-time code at
 * https://<extension id>.chromiumapp.org/, which only this extension can read.
 * PKCE ties the code to this sign-in: the server hands out an API token only to
 * the holder of the verifier. The token expires (30 days); then sign in again.
 */

export interface SsoSession {
  /** The server this session is for. */
  server: string;
  provider: string;
  label: string;
  token: string;
  tokenId: string;
  expiresAt?: number;
  user: { id: string; name: string; email?: string };
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const random = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function pkce() {
  const verifier = random(32);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

export function startUrl(serverUrl: string, provider: string, o: { redirectUri: string; state: string; challenge: string }) {
  const q = new URLSearchParams({ client: 'extension', redirect_uri: o.redirectUri, state: o.state, code_challenge: o.challenge, code_challenge_method: 'S256' });
  return `${serverUrl}/api/auth/sso/${encodeURIComponent(provider)}/start?${q}`;
}

const MESSAGES: Record<string, string> = {
  not_invited: 'You do not have an account on this server yet. Ask an administrator to add you.',
  email_not_verified: 'Your identity provider did not confirm your email address. Ask an administrator to add you.',
  domain_not_allowed: 'Sign in with your work account.',
  tenant_not_allowed: 'Your organisation is not allowed to sign in to this server.',
  account_disabled: 'Your account is disabled. Ask an administrator.',
  access_denied: 'Sign-in was cancelled.',
  extension_not_allowed: 'This server does not allow this extension. Add its origin to EXTENSION_ORIGINS on the server.',
};

/** Reads the provider's answer from the chromiumapp.org URL. Throws a readable error. */
export function readResult(resultUrl: string | undefined, expectState: string): string {
  if (!resultUrl) throw new Error('Sign-in was cancelled.');
  const q = new URL(resultUrl).searchParams;
  if (q.get('state') !== expectState) throw new Error('Sign-in answer did not match this sign-in; try again.');
  const err = q.get('error');
  if (err) throw new Error(MESSAGES[err] ?? q.get('error_description') ?? 'Sign-in failed.');
  const code = q.get('code');
  if (!code) throw new Error('Sign-in failed: no code came back.');
  return code;
}

/** Runs the whole sign-in. Needs the "identity" permission. */
export async function signInWithSso(serverUrl: string, provider: { id: string; label: string }): Promise<SsoSession> {
  const redirectUri = chrome.identity.getRedirectURL('sso');
  const state = random(16);
  const { verifier, challenge } = await pkce();
  let result: string | undefined;
  try {
    result = await chrome.identity.launchWebAuthFlow({ url: startUrl(serverUrl, provider.id, { redirectUri, state, challenge }), interactive: true });
  } catch (e) {
    // Chrome reports a closed window or a page that never redirects as an error.
    throw new Error(/did not approve|closed|cancel/i.test(String((e as Error)?.message)) ? 'Sign-in was cancelled.' : `Sign-in failed: ${(e as Error)?.message ?? e}`);
  }
  const code = readResult(result, state);
  const res = await fetch(`${serverUrl}/api/auth/sso/token`, {
    method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirectUri }),
  });
  const data = await res.json().catch(() => ({})) as { token?: string; tokenId?: string; expiresAt?: number; user?: SsoSession['user']; error?: string; code?: string };
  if (!res.ok || !data.token || !data.tokenId || !data.user) throw new Error((data.code && MESSAGES[data.code]) ?? data.error ?? `Sign-in failed (${res.status})`);
  return { server: serverUrl, provider: provider.id, label: provider.label, token: data.token, tokenId: data.tokenId, expiresAt: data.expiresAt, user: data.user };
}
