import { googleConnector, microsoftConnector, OidcConnector } from './oidc.js';
import type { SsoConnector } from './types.js';
import type { SsoServiceOptions } from './service.js';

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * SSO set-up from environment variables. Each provider is on when its client id
 * is set:
 *
 *   SSO_GOOGLE_CLIENT_ID, SSO_GOOGLE_CLIENT_SECRET, SSO_GOOGLE_DOMAINS
 *   SSO_MICROSOFT_CLIENT_ID, SSO_MICROSOFT_CLIENT_SECRET, SSO_MICROSOFT_TENANT, SSO_MICROSOFT_ALLOWED_TENANTS
 *   SSO_OIDC_ISSUER, SSO_OIDC_CLIENT_ID, SSO_OIDC_CLIENT_SECRET, SSO_OIDC_LABEL   (Okta, Auth0, Keycloak, ...)
 *
 * Shared: SSO_ALLOWED_DOMAINS, AUTH_ADMINS, PUBLIC_URL.
 */
export function ssoFromEnv(env: NodeJS.ProcessEnv = process.env): SsoServiceOptions {
  const connectors: SsoConnector[] = [];
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`${name} is required with the SSO provider it belongs to`);
    return v;
  };
  if (env.SSO_GOOGLE_CLIENT_ID) {
    connectors.push(googleConnector({ clientId: env.SSO_GOOGLE_CLIENT_ID, clientSecret: need('SSO_GOOGLE_CLIENT_SECRET'), hostedDomains: list(env.SSO_GOOGLE_DOMAINS) }));
  }
  if (env.SSO_MICROSOFT_CLIENT_ID) {
    connectors.push(microsoftConnector({
      clientId: env.SSO_MICROSOFT_CLIENT_ID, clientSecret: need('SSO_MICROSOFT_CLIENT_SECRET'),
      tenant: env.SSO_MICROSOFT_TENANT || undefined, allowedTenants: list(env.SSO_MICROSOFT_ALLOWED_TENANTS),
    }));
  }
  if (env.SSO_OIDC_CLIENT_ID) {
    connectors.push(new OidcConnector({
      id: 'oidc', label: env.SSO_OIDC_LABEL || 'Single sign-on', issuer: need('SSO_OIDC_ISSUER'),
      clientId: env.SSO_OIDC_CLIENT_ID, clientSecret: env.SSO_OIDC_CLIENT_SECRET || undefined,
    }));
  }
  return {
    connectors,
    policy: { allowedDomains: list(env.SSO_ALLOWED_DOMAINS), admins: list(env.AUTH_ADMINS) },
    publicUrl: env.PUBLIC_URL?.replace(/\/$/, '') || undefined,
  };
}
