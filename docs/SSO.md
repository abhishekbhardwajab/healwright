# Single sign-on (Google, Microsoft, OIDC)

healwright signs people in with their work account, built in: no proxy to run.
Google and Microsoft Entra ID ship as presets; any standard OpenID Connect
provider (Okta, Auth0, Keycloak, ...) works with three settings. The Chrome
extension signs in the same way.

![Sign-in page with Google and Microsoft](screenshots/sso-signin.png)

## Quick start

1. Register an app with the provider (below). The redirect URL is
   `<PUBLIC_URL>/api/auth/sso/<provider>/callback`, for example
   `https://healwright.example.com/api/auth/sso/google/callback`. The studio
   prints the exact URLs when it starts.
2. Start the studio:

   ```bash
   AUTH_MODE=sso \
   PUBLIC_URL=https://healwright.example.com \
   SSO_GOOGLE_CLIENT_ID=... SSO_GOOGLE_CLIENT_SECRET=... \
   SSO_ALLOWED_DOMAINS=example.com \
   AUTH_ADMINS=you@example.com \
   npm start
   ```

3. Sign in as the admin, then give people workspace roles in **👥 Members**.

`AUTH_MODE=sso` offers only SSO. `AUTH_MODE=local` with SSO settings offers
passwords **and** SSO buttons; a person whose verified SSO email matches their
password account gets the same account either way.

![Passwords and SSO side by side](screenshots/sso-signin-mixed.png)

## Settings

| Env var | Purpose |
|---|---|
| `SSO_GOOGLE_CLIENT_ID`, `SSO_GOOGLE_CLIENT_SECRET` | Turns on **Sign in with Google**. |
| `SSO_GOOGLE_DOMAINS` | Google Workspace domain(s), comma-separated. Only accounts of those domains (the `hd` claim) may sign in; personal Gmail is refused. |
| `SSO_MICROSOFT_CLIENT_ID`, `SSO_MICROSOFT_CLIENT_SECRET` | Turns on **Sign in with Microsoft** (Entra ID). |
| `SSO_MICROSOFT_TENANT` | Your tenant id or domain (recommended: single tenant). Default `organizations` (any work account, see below). |
| `SSO_MICROSOFT_ALLOWED_TENANTS` | With a multi-tenant setting: tenant ids allowed to sign in. |
| `SSO_OIDC_ISSUER`, `SSO_OIDC_CLIENT_ID`, `SSO_OIDC_CLIENT_SECRET`, `SSO_OIDC_LABEL` | Any OIDC provider, found through `<issuer>/.well-known/openid-configuration`. The button says `SSO_OIDC_LABEL` (default "Single sign-on"). |
| `SSO_ALLOWED_DOMAINS` | Email domains whose people get an account on their first sign-in. |
| `AUTH_ADMINS` | Emails that become administrators on their first sign-in. Set it for the first admin of an `AUTH_MODE=sso` studio. |
| `PUBLIC_URL` | Where people reach the studio. Redirect URLs are built from it; set it whenever the studio is behind a proxy or on the network. |

## Who can sign in

A sign-in is accepted when one of these holds, in this order:

1. The person signed in with this provider account before.
2. Their **verified** email matches an account that exists: one an admin added
   in **People** (no invite link needed: they just sign in), or a local
   password account. The SSO identity is linked to it.
3. Their **verified** email is in `SSO_ALLOWED_DOMAINS` or `AUTH_ADMINS`: an
   account is created. It has no workspace access until an owner adds them.

Everyone else is refused with a message saying why, and the refusal is in the
admin audit log (`auth.login_failed` with the reason). Disabled people are
refused, as everywhere. With no `SSO_ALLOWED_DOMAINS`, only people an admin
added can get in.

New sign-ins are recorded as `auth.login` (and `user.created` or
`auth.identity_linked` when that happened), with the provider.

### Microsoft and email addresses

Entra ID does not verify the `email` claim: the admin of *any* tenant can put
any address there. So healwright trusts a Microsoft email (for linking and for
the domain rule) only when it comes from a tenant you chose:

- `SSO_MICROSOFT_TENANT` is your tenant (single tenant): trusted.
- multi-tenant (`organizations`/`common`) with `SSO_MICROSOFT_ALLOWED_TENANTS`: only those tenants may sign in, and they are trusted.
- multi-tenant without a list: anyone with a work account may *try*, but their
  email is trusted only when Entra marks its domain verified (optional claim
  `xms_edov`). Otherwise the sign-in is refused (`email_not_verified`).

Personal Microsoft accounts are never trusted for email.

## Registering the app

**Google** (Google Cloud console → APIs & Services → Credentials): create an
OAuth client ID of type *Web application*, add the redirect URL above, and
configure the OAuth consent screen (internal, for a Workspace organisation).

**Microsoft** (Entra admin center → App registrations → New registration):
choose *Accounts in this organizational directory only* (single tenant) unless
you need more, add a *Web* redirect URI, then create a client secret under
*Certificates & secrets*. Optional: add the `email` and `xms_edov` optional
claims to the ID token.

**Other OIDC providers**: create a confidential web client with the
authorization code grant and the redirect URL above, scopes `openid email profile`.

## How it works

- Authorization code flow with **PKCE (S256)**, `state` and `nonce`. The
  client secret and tokens never reach the browser.
- The ID token is verified on the server: signature against the provider's
  published keys (RS/PS/ES 256-512; keys refreshed on rotation; `none` and HMAC
  refused), issuer, audience (`azp` when there are several), expiry, not-before
  and nonce. The access token is not used.
- **Login CSRF.** The `state` is tied to the browser that started the sign-in by
  an `HttpOnly`, `SameSite=Lax` cookie scoped to `/api/auth/sso`, and is single-use
  (10 minutes). A callback URL opened in another browser does nothing.
- After the callback, the person gets the usual `HttpOnly`, `SameSite=Strict`
  session cookie, the same as a password sign-in. Signing out deletes it.
- Only same-site paths are accepted as the page to return to.
- The sign-in routes call out to the provider, so they use the "expensive" rate-limit bucket.

## The Chrome extension

In the extension's settings choose **Single sign-on**, then the provider. The
extension opens the studio's sign-in with `chrome.identity.launchWebAuthFlow`;
the studio runs the same flow and policy as above and, instead of a cookie,
sends a one-time code (2 minutes) to `https://<extension id>.chromiumapp.org/`.
The extension trades the code, with its PKCE verifier, for a personal API token
named *Chrome extension (Google)*, valid 30 days. **Sign out** revokes it.

The redirect is only accepted for extension ids in `EXTENSION_ORIGINS` (the
bundled id by default), and the code is useless without the verifier the
extension kept.

![Extension signed in with Google](screenshots/extension-sso.png)

## Adding a provider (SAML and others)

Sign-in providers are `SsoConnector`s (`src/team/sso/types.ts`): `beginLogin`
returns the provider URL plus secrets kept on the server, `completeLogin` turns
the callback into an `ExternalIdentity` (`subject`, `email`, `emailVerified`).
Who may sign in, account linking, sessions, the extension flow and the audit
trail are shared (`SsoService`), so a connector only speaks its protocol:

```ts
import { startServer } from './src/server/index.js';
import { OidcConnector, googleConnector } from './src/team/sso/oidc.js';

startServer({
  port: 3000, dataDir: './data', auth: 'sso',
  sso: {
    connectors: [
      googleConnector({ clientId, clientSecret, hostedDomains: ['example.com'] }),
      new OidcConnector({ id: 'okta', label: 'Okta', issuer: 'https://example.okta.com', clientId, clientSecret }),
    ],
    policy: { allowedDomains: ['example.com'], admins: ['you@example.com'] },
  },
});
```

A SAML connector fits the same interface (its `completeLogin` reads the
`SAMLResponse`; the callback then also needs a `POST` route exempt from the
same-origin check, since the IdP posts it). It is not built yet.

## Hosted, multi-tenant deployments

An `SsoService` serves one tenant, like a `Store`: a hosted deployment resolves
the tenant first, then builds (or caches) that tenant's `SsoService` from its
own connectors and policy and passes it as `startServer({ sso })` or to
`mountSsoRoutes`. Pending sign-ins and extension codes live in an
`SsoStateStore` (in memory by default); pass a shared one (Redis, the database)
when more than one instance serves a tenant. External identities are stored per
tenant (`user_identities` in `docs/schema.sql`), so the same Google account can
belong to two tenants without them seeing each other.

## API

| Method and path | |
|---|---|
| `GET /api/auth/me` | Adds `sso: [{ id, label, kind }]` (the buttons) and `passwords` (password sign-in offered) |
| `GET /api/auth/sso/:id/start?return=/path` | Sends the browser to the provider |
| `GET /api/auth/sso/:id/start?client=extension&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256` | Same, for the extension |
| `GET /api/auth/sso/:id/callback` | The provider's redirect. Ends at the return path, or `/?sso_error=<reason>` |
| `POST /api/auth/sso/token` | `{ code, code_verifier, redirect_uri }` → `{ token, tokenId, expiresAt, user }` (extension) |
